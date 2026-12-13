import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SendMessageRequest } from "@photon-ai/api";
import { z } from "zod";
import { config } from "../config";
import { read, type DB } from "../store";

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,180}$/);
const time = z.iso.datetime({ offset: true });
const snapshot = z.object({
  id,
  projectId: id.optional(),
  platform: z.literal("imessage").optional(),
});
// These helpers run after Standard Webhooks verification. A payload alone is
// never a way to learn a new phone, project, recipient, or thread target.
const inbound = z.object({
  type: z.literal("message.received"),
  data: z.object({
    projectId: id,
    object: z.object({
      id,
      projectId: id.optional(),
      parentMessageId: id.nullish(),
      createdAt: time,
      timestamps: z.object({ receivedAt: time }).optional(),
      platform: z.literal("imessage"),
      status: z.literal("received").optional(),
      deletedAt: z.null().optional(),
      space: snapshot.extend({
        kind: z.literal("direct"),
        participantIds: z.array(id).length(2).optional(),
      }),
      sentBy: snapshot.extend({ kind: z.literal("human") }),
      receivedBy: snapshot.extend({ kind: z.literal("agent").optional() }),
      addressedTo: snapshot.optional(),
      content: z.discriminatedUnion("type", [
        z.object({ type: z.literal("text"), text: z.string().trim().min(1) }),
        z.object({
          type: z.literal("reaction"),
          reaction: z.string().max(64),
          kind: z.enum(["native", "emoji"]).default("emoji"),
          action: z.never().optional(),
          text: z.never().optional(),
        }),
      ]),
    }),
  }),
});

function pin(db: DB) {
  const line = process.env.PHOTON_SENDER_ID;
  const p = db.photonSpace;
  const { spaceId, projectId } = config.photon;
  if (
    !p?.personId ||
    !p.senderId ||
    ![p.spaceId, p.personId, p.senderId, projectId].every(
      (value) => id.safeParse(value).success,
    ) ||
    p.senderId === p.personId ||
    (spaceId && spaceId !== p.spaceId) ||
    (line && line !== p.senderId)
  )
    return;
  return {
    spaceId: p.spaceId,
    personId: p.personId,
    senderId: p.senderId,
    projectId,
  };
}

function accepted(db: DB, messageId: string) {
  const p = pin(db);
  if (!p || !id.safeParse(messageId).success) return;
  const matches = db.messages.filter((m) => m.id === messageId);
  if (matches.length !== 1) return;
  const m = matches[0],
    origin = m.photonOrigin;
  if (
    m.direction !== "in" ||
    m.channel !== "photon" ||
    m.failed ||
    m.mocked ||
    !origin ||
    origin.projectId !== p.projectId ||
    origin.spaceId !== p.spaceId ||
    origin.senderId !== p.senderId ||
    origin.personId !== p.personId ||
    !time.safeParse(origin.sentAt).success
  )
    return;
  return { origin, text: m.text };
}

// An outgoing provider ID is distinct from our local idempotency key. Follow
// its reply link back to a human message in this same paired conversation.
function priorReply(db: DB, providerId: string) {
  const matches = db.messages.filter((m) => m.providerId === providerId);
  if (matches.length !== 1) return;
  const m = matches[0];
  if (
    m.direction !== "out" ||
    m.channel !== "photon" ||
    m.failed ||
    m.mocked !== false ||
    !m.replyTo ||
    !accepted(db, m.replyTo)
  )
    return;
  return { key: m.id, anchor: m.replyTo };
}

function received(event: unknown, db: DB) {
  const p = pin(db);
  const data = inbound.safeParse(event).data?.data;
  if (!p || !data || data.projectId !== p.projectId) return;
  const m = data.object;
  const ids = m.space.participantIds;
  if (
    m.space.id !== p.spaceId ||
    m.receivedBy.id !== p.senderId ||
    m.sentBy.id !== p.personId ||
    (m.addressedTo && m.addressedTo.id !== p.senderId) ||
    [m, m.space, m.receivedBy, m.sentBy, m.addressedTo].some(
      (o) => o?.projectId !== undefined && o.projectId !== p.projectId,
    ) ||
    (ids && !(ids.includes(p.personId) && ids.includes(p.senderId))) ||
    m.parentMessageId === m.id
  )
    return;
  return m;
}

/** The location handler masks the text before it reaches the ledger. */
export function readReceiptTarget(event: unknown) {
  const m = received(event, read());
  if (m?.content.type === "text") return m.id;
}

/** Pass the verified envelope after recordPhotonInbound accepts its text. */
export function photonThreadReference(event: unknown) {
  const db = read(),
    m = received(event, db);
  if (!m || m.content.type !== "text") return;
  const row = accepted(db, m.id);
  if (!row || row.origin.sentAt !== m.createdAt || row.text !== m.content.text)
    return;
  const parent = m.parentMessageId;
  if (parent && (priorReply(db, parent) || accepted(db, parent)))
    return { messageId: m.id, parentMessageId: parent };
  return { messageId: m.id };
}

/** An invalid thread reference must not turn into an unthreaded send. */
export function threadedTextBody(
  spaceId: string,
  senderId: string,
  text: string,
  replyTo?: string,
): SendMessageRequest | undefined {
  const db = read(),
    p = pin(db);
  if (
    !p ||
    spaceId !== p.spaceId ||
    senderId !== p.senderId ||
    !text.trim() ||
    (replyTo !== undefined && !accepted(db, replyTo))
  )
    return;
  return {
    spaceId,
    senderId,
    content: { type: "text", format: "plain", text },
    ...(replyTo ? { parentMessageId: replyTo } : {}),
  };
}

const fresh = (at: string) => {
  const age = Date.now() - Date.parse(at);
  return age >= 0 && age < 300_000;
};
const emoji = new RegExp("^\\p{RGI_Emoji}$", "v");
const native = new Set([
  "like",
  "love",
  "dislike",
  "laugh",
  "emphasize",
  "question",
]);
function reactionInfo(event: unknown, db: DB) {
  const m = received(event, db);
  if (
    !m ||
    m.content.type !== "reaction" ||
    !m.parentMessageId ||
    !fresh(m.createdAt) ||
    (m.timestamps && !fresh(m.timestamps.receivedAt)) ||
    db.messages.some((row) => row.id === m.id || row.providerId === m.id)
  )
    return;
  const target = priorReply(db, m.parentMessageId);
  if (!target) return;
  const { kind, reaction } = m.content;
  if (kind === "emoji" ? !emoji.test(reaction) : !native.has(reaction)) return;
  return {
    target,
    info: {
      messageId: m.id,
      parentMessageId: m.parentMessageId,
      kind,
      reaction,
    },
  };
}

/** Metadata only. A reaction never enters chat, the planner or approvals. */
export function receivedPhotonReaction(event: unknown) {
  return reactionInfo(event, read())?.info;
}

const keyFor = (purpose: string, messageId: string) =>
  purpose +
  "-" +
  createHash("sha256")
    .update(JSON.stringify([config.photon.projectId, messageId]))
    .digest("hex");

/** Optional plain-text response on the original thread. Never send from here. */
export function photonReactionAck(event: unknown) {
  const db = read(),
    tap = reactionInfo(event, db);
  if (!tap || tap.target.key.startsWith("reaction-ack-")) return;
  const key = keyFor("reaction-ack", tap.info.messageId);
  if (db.messages.some((m) => m.id === key)) return;
  return {
    key,
    replyTo: tap.target.anchor,
    text: "I saw your reaction. No action taken.",
  };
}

// Photon Beta iMessage supports replies but not native Tapbacks. A separately
// configured provider must explicitly support the operation and perform it once.
export type PhotonReactionProvider = {
  supportsReactions: true;
  sendOnce(request: {
    projectId: string;
    spaceId: string;
    senderId: string;
    parentMessageId: string;
    reaction: string;
    idempotencyKey: string;
    signal: AbortSignal;
  }): Promise<{ id: string; status?: string } | undefined>;
};

export async function sendPhotonReaction(
  messageId: string,
  reaction: string,
  provider?: PhotonReactionProvider,
) {
  if (provider?.supportsReactions !== true) return "unsupported";
  const db = read(),
    p = pin(db),
    target = accepted(db, messageId);
  if (
    !p ||
    !target ||
    !fresh(target.origin.sentAt) ||
    config.photon.mock ||
    !config.photon.webhookSecret ||
    typeof reaction !== "string" ||
    !emoji.test(reaction)
  )
    return "blocked";
  const key = keyFor("reaction", messageId);
  const dir = path.join(config.dataDir, "photon-reactions");
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, key), "", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EEXIST"
      ? "duplicate"
      : "blocked";
  }
  try {
    const receipt = await provider.sendOnce({
      projectId: p.projectId,
      spaceId: p.spaceId,
      senderId: p.senderId,
      parentMessageId: messageId,
      reaction,
      idempotencyKey: key,
      signal: AbortSignal.timeout(8000),
    });
    if (receipt?.status === "failed") return "failed";
    return receipt?.id ? "accepted" : "unknown";
  } catch {
    return "unknown";
  }
}
