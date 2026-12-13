import { isDeepStrictEqual } from "node:util";
import { Photon } from "@photon-ai/api";
import { z } from "zod";
import { config } from "../config";
import { pendingMailParent } from "../mailbox/approval";
import { pendingContactParent } from "../personal/contacts";
import { pendingReservationParent } from "../personal/reservation";
import { numberCheckQuestion } from "../autonomy/preflight";
import { pairing } from "../personal/tasks";
import { read, type DB, type Message } from "../store";

// Keep the cooldown and in-flight check together across Next module reloads.
const key = Symbol.for("kuebiko.tapbackPoll");
const host = globalThis as typeof globalThis & {
  [key]?: { running: boolean; nextAt: number };
};
const pageSize = 35;
const id = z.string().regex(/^[A-Za-z0-9_-]{1,180}$/);
const time = z.iso.datetime({ offset: true });
const entity = {
  id,
  projectId: id.optional(),
  platform: z.literal("imessage").optional(),
};

// Drop handles, metadata and unrelated content before invoking the handler.
const like = z.object({
  id,
  projectId: id,
  parentMessageId: id,
  platform: z.literal("imessage"),
  status: z.literal("received"),
  deletedAt: z.null().optional(),
  createdAt: time,
  timestamps: z.object({ receivedAt: time }).optional(),
  addressedTo: z.never().optional(),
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
});

function pending(db: DB, row: Message, now: number, preview?: Message) {
  const at = Date.parse(row.at);
  if (
    row.direction !== "out" ||
    row.channel !== "photon" ||
    row.mocked !== false ||
    row.failed ||
    row.text === numberCheckQuestion ||
    (row.notification && (row.callbackOffer || row.phoneOffer)) ||
    (row.callbackOffer && row.phoneOffer) ||
    !(at <= now)
  )
    return false;
  const callback = row.callbackOffer;
  if (callback)
    return (
      !callback.closedAt &&
      Number.isFinite(callback.expiresAt) &&
      callback.expiresAt > now &&
      db.messages.findLast((m) => m.callbackOffer) === row
    );
  if (row.phoneOffer) return !row.phoneOffer.answeredAt && now - at < 3_600_000;
  const n = row.notification;
  if (!n) return !!row.replyTo && now - at < 300_000 && row === preview;
  if (n.purpose !== "approval") return false;
  const open = db.approvals.filter(
    (a) => a.runId === n.runId && a.status === "pending" && !a.used,
  );
  const item = open[0];
  return (
    open.length === 1 &&
    item.allowLike === true &&
    item.amountUsd === 0 &&
    !item.usedAt &&
    Date.parse(item.createdAt) <= at &&
    Date.parse(item.expiresAt) > now
  );
}

function targets() {
  const { apiKey, projectId, mock, webhookSecret } = config.photon;
  if (
    process.env.KUEBIKO_RICH_MESSAGES !== "1" ||
    mock !== false ||
    !apiKey.trim() ||
    !webhookSecret.trim()
  )
    return;
  const db = read(),
    pin = db.photonSpace,
    owner = pairing(db);
  if (
    !owner ||
    !pin?.personId ||
    !pin.senderId ||
    pin.personId === pin.senderId ||
    ![pin.senderId, pin.spaceId, pin.personId, projectId].every(
      (v) => id.safeParse(v).success,
    )
  )
    return;
  const now = Date.now();
  const preview = pendingReservationParent(db) ?? pendingContactParent(db) ?? pendingMailParent(db);
  const prompts = new Map<string, Message>();
  for (const row of db.messages) {
    const parent = row.providerId;
    if (
      !parent ||
      parent === row.id ||
      !pending(db, row, now, preview) ||
      !id.safeParse(parent).success
    )
      continue;
    if (
      db.messages.some(
        (m) =>
          m.reactionTo === parent || (m !== row && m.providerId === parent),
      )
    )
      continue;
    prompts.set(parent, row);
  }
  if (prompts.size)
    return {
      owner,
      projectId,
      apiKey,
      spaceId: pin.spaceId,
      senderId: pin.senderId,
      personId: pin.personId,
      prompts,
      db,
    };
}

type Targets = NonNullable<ReturnType<typeof targets>>;
function matches(m: z.infer<typeof like>, target: Targets) {
  const { senderId, personId, spaceId, projectId } = target;
  const ids = m.space.participantIds;
  if (
    m.sentBy.id !== personId ||
    m.receivedBy.id !== senderId ||
    m.space.id !== spaceId ||
    (ids && !(ids.includes(personId) && ids.includes(senderId))) ||
    [m, m.sentBy, m.receivedBy, m.space].some(
      (v) => v.projectId !== undefined && v.projectId !== projectId,
    )
  )
    return false;
  const created = Date.parse(m.createdAt),
    received = Date.parse(m.timestamps?.receivedAt ?? m.createdAt);
  const now = Date.now();
  const parent = target.prompts.get(m.parentMessageId);
  return (
    !!parent &&
    Math.abs(received - created) <= 10_000 &&
    Math.min(created, received) >= Date.parse(parent.at) &&
    Math.min(created, received) > now - 300_000 &&
    Math.max(created, received) <= now
  );
}

/** Read one page for eligible prompts only. The shared webhook handler owns
 * the atomic decision, including deduplication between webhook and poll. */
export async function pollTapbacks(
  handler: (event: unknown) => Promise<void>,
): Promise<void> {
  const state = (host[key] ??= { running: false, nextAt: 0 });
  if (state.running || Date.now() < state.nextAt) return;
  state.running = true;
  try {
    const initial = targets();
    if (!initial) return;
    const { apiKey, projectId, senderId, spaceId } = initial;
    state.nextAt = Date.now() + 12_000;
    const client = new Photon({
      retry: false,
      telemetry: false,
      timeoutMs: 5000,
      headers: {
        Authorization: "Bearer " + apiKey,
        "Photon-Version": "2026-07-01",
      },
    });
    const page = await client.projects.listMessages({
      path: { id: projectId },
      query: { spaceId, perspectiveUserId: senderId, pageSize },
    });
    if (!Array.isArray(page?.items)) return;
    const seen = new Set<string>();
    for (const candidate of page.items.slice(0, pageSize)) {
      const m = like.safeParse(candidate).data;
      if (!m || seen.has(m.id) || !matches(m, initial)) continue;
      // A webhook, user cancellation or re-pairing may have won the race
      // during the GET or while the previous handler was running.
      const current = targets();
      if (
        !current ||
        current.owner !== initial.owner ||
        current.apiKey !== apiKey
      )
        return;
      const parent = m.parentMessageId;
      if (
        !isDeepStrictEqual(
          current.prompts.get(parent),
          initial.prompts.get(parent),
        ) ||
        current.db.messages.some(
          (entry) => entry.id === m.id || entry.providerId === m.id,
        )
      )
        continue;
      seen.add(m.id);
      initial.prompts.delete(parent);
      await handler({
        type: "message.received",
        data: { projectId, object: m },
      });
    }
  } catch {
    // Keep a failed lookup isolated from the timer. Never log private data.
  } finally {
    state.running = false;
  }
}
