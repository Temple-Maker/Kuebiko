import { pendingMailParent } from "../mailbox/approval";
import { pendingContactParent } from "../personal/contacts";
import { isReservationPreview } from "../personal/reservation";
import { createHash } from "node:crypto";
import { z } from "zod";
import { takeOffer } from "../autonomy/consent";
import { phoneQuestion, numberCheckQuestion } from "../autonomy/preflight";
import { config } from "../config";
import { now, update } from "../store";
import { approvalPrompt, decide } from "../trust/approvals";
import { pairing } from "../personal/tasks";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,180}$/);
const entity = {
  id,
  projectId: id.optional(),
  platform: z.literal("imessage").optional(),
};
const like = z.object({
  type: z.literal("message.received"),
  data: z.object({
    projectId: id,
    object: z.object({
      id,
      parentMessageId: id,
      platform: z.literal("imessage"),
      projectId: id.optional(),
      status: z.literal("received").optional(),
      deletedAt: z.null().optional(),
      createdAt: z.iso.datetime({ offset: true }),
      addressedTo: z.never().optional(),
      timestamps: z
        .object({ receivedAt: z.iso.datetime({ offset: true }) })
        .optional(),
      sentBy: z.object({ ...entity, kind: z.literal("human") }),
      receivedBy: z.object({ ...entity, kind: z.literal("agent").optional() }),
      space: z.object({
        ...entity,
        kind: z.literal("direct"),
        participantIds: z.array(id).length(2).optional(),
      }),
      content: z.object({
        type: z.literal("reaction"),
        kind: z.literal("native"),
        reaction: z.literal("like"),
        action: z.never().optional(),
        text: z.never().optional(),
      }),
    }),
  }),
});

// Only provider-verified events. An approval belongs to the exact delivered
// question. Never reinterpret it as a bare "yes" to the latest active prompt.
export function acceptTapback(
  event: unknown,
  reactionSource?: "webhook" | "poll",
) {
  const data = like.safeParse(event).data?.data;
  if (!data || data.projectId !== config.photon.projectId || config.photon.mock)
    return;
  const m = data.object;
  const sent = Date.parse(m.createdAt);
  if (
    [m, m.sentBy, m.receivedBy, m.space].some(
      (v) => v.projectId !== undefined && v.projectId !== data.projectId,
    ) ||
    sent > Date.now() ||
    sent <= Date.now() - 300000
  )
    return;
  if (m.timestamps) {
    const received = Date.parse(m.timestamps.receivedAt);
    if (
      received > Date.now() ||
      received <= Date.now() - 300000 ||
      Math.abs(received - sent) > 10000
    )
      return;
  }
  const target = update((db) => {
    const pin = db.photonSpace;
    if (
      !pin ||
      !pairing(db) ||
      pin.personId !== m.sentBy.id ||
      pin.spaceId !== m.space.id ||
      pin.senderId !== m.receivedBy.id ||
      m.id === m.parentMessageId ||
      (m.space.participantIds && new Set(m.space.participantIds).size !== 2) ||
      m.space.participantIds?.some(
        (i) => i !== pin.personId && i !== pin.senderId,
      ) ||
      db.messages.some(
        (row) =>
          row.id === m.id ||
          row.providerId === m.id ||
          row.reactionTo === m.parentMessageId,
      )
    )
      return;
    const parents = db.messages.filter(
      (row) => row.providerId === m.parentMessageId,
    );
    const row = parents[0];
    if (
      parents.length !== 1 ||
      row.channel !== "photon" ||
      row.direction !== "out" ||
      row.failed ||
      row.mocked !== false ||
      !(Date.parse(row.at) <= sent)
    )
      return;
    const key =
      "like-" + createHash("sha256").update(m.parentMessageId).digest("hex");
    const mark = () =>
      db.messages.push({
        id: m.id,
        at: now(),
        channel: "photon",
        direction: "in",
        text: "👍",
        privateKind: "reaction",
        reactionTo: m.parentMessageId,
        reactionSource,
        photonOrigin: {
          personId: pin.personId!,
          senderId: pin.senderId!,
          spaceId: pin.spaceId,
          projectId: data.projectId,
          sentAt: m.createdAt,
        },
      });
    const numberCheck = row.text === numberCheckQuestion;
    if (
      row.phoneOffer &&
      (row.callbackOffer || row.notification || row.replyTo)
    )
      return;
    if (numberCheck && (!row.phoneOffer || reactionSource !== "webhook"))
      return;
    if (row.callbackOffer) {
      const consent = takeOffer(db, row, pairing(db)!, m.id, sent, true);
      if (!consent) return;
      mark();
      return { key, consent };
    }
    const offer = row.phoneOffer;
    if (
      offer &&
      (row.text === phoneQuestion || numberCheck) &&
      !offer.answeredAt &&
      sent - Date.parse(row.at) < 3600000 &&
      /^[a-z0-9.-]{3,128}$/.test(offer.host) &&
      /^\(\d{3}\) \d{3}-\d{4}$/.test(offer.number)
    ) {
      mark();
      offer.answeredAt = now();
      if (numberCheck)
        return {
          key,
          text:
            "Here’s the clinic’s number: " +
            offer.number +
            ". No form was sent.",
        };
      return {
        key,
        text:
          "The office number listed on " +
          offer.host +
          " is " +
          offer.number +
          ". I left SMS consent off and didn’t resubmit the form.",
      };
    }
    if (row.replyTo && !row.notification && reactionSource) {
      const contact = pendingContactParent(db) === row;
      const mail = pendingMailParent(db) === row;
      if (contact && mail) return;
      if (contact || mail) {
        mark();
        return {
          key,
          mail: {
            contact,
            parent: m.parentMessageId,
            photonId: m.id,
            sentAt: m.createdAt,
          },
        };
      }
    }
    if (row.replyTo && isReservationPreview(db, row)) {
      mark();
      return {
        key,
        reservation: {
          parent: m.parentMessageId,
          photonId: m.id,
          sentAt: m.createdAt,
        },
      };
    }
    const n = row.notification;
    if (n?.purpose !== "approval") return;
    const run = db.runs.find(
      (r) =>
        r.id === n.runId &&
        r.userId === "me" &&
        r.status === "waiting_approval" &&
        !r.endedAt &&
        !r.cancelRequested,
    );
    const pending = db.approvals.filter(
      (a) => a.runId === n.runId && a.status === "pending" && !a.used,
    );
    const item = pending[0];
    if (
      !run ||
      pending.length !== 1 ||
      item.allowLike !== true ||
      item.amountUsd !== 0 ||
      row.text !== approvalPrompt(item, run) ||
      !(
        Date.parse(item.createdAt) <= Date.parse(row.at) &&
        Date.parse(item.expiresAt) > Date.now() &&
        Date.parse(item.expiresAt) > sent
      )
    )
      return;
    mark();
    return { key, approval: item.id };
  });
  if (!target) return;
  if (target.mail) return { key: target.key, mail: target.mail };
  if (target.reservation)
    return { key: target.key, reservation: target.reservation };
  if (target.consent) return { key: target.key, consent: target.consent };
  if (target.approval) {
    const result = decide(target.approval, true, "photon", m.createdAt, m.id);
    return {
      key: target.key,
      text:
        result?.status === "approved"
          ? "Thanks. I’ll check the details once more."
          : "That approval has closed. I didn’t proceed.",
    };
  }
  if (target.text) return { key: target.key, text: target.text };
}
