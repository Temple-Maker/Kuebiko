// Read-only audit. The webhook verifies the signature at ingestion. This
// checks its recorded origin and command against Photon, without logging either.
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { Photon } from "@photon-ai/api";
import { z } from "zod";
import { config } from "../lib/config";
import { matchesReminderReceipt, reminderAlert } from "../lib/personal/reminder-copy";
import { matchesInbound, pairing } from "../lib/personal/tasks";
import { read, type DB, type Message } from "../lib/store";

type Ledger = DB & {
  personal?: {
    reminders: {
      text: string;
      createdAt: number;
      owner: string;
      source: string;
      due: number;
      status: string;
    }[];
  };
};
const pacific = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  dateStyle: "medium",
  timeStyle: "long",
});
const explicit =
  /^(?:please +)?remind +me +in +([1-9]\d*) +(minute|hour|day)s? +to +(.+)$/i;
const iso = z.iso.datetime({ offset: true });
const skew = 2_000; // Only for comparisons between provider and host clocks.

function evidence(db: Ledger) {
  const pin = db.photonSpace,
    owner = pairing(db);
  if (config.photon.mock || !owner || !pin?.senderId || !pin.personId)
    return "not_live_or_unpaired";
  // Select before testing the outcome. Never borrow an earlier success.
  const rows = db.personal?.reminders ?? [];
  const item = rows.at(-1);
  const request = db.messages.findLast(
    (m) =>
      m.channel === "photon" && m.direction === "in" && explicit.test(m.text),
  );
  if (!item) return request ? "missing_reminder" : "no_reminder";
  const sentAt = request?.photonOrigin?.sentAt;
  if (
    !request ||
    !sentAt ||
    !iso.safeParse(sentAt).success ||
    !matchesInbound(db, request.text, {
      by: "photon",
      photonId: request.id,
      sentAt,
    }) ||
    item.owner !== owner ||
    item.source !== createHash("sha256").update(request.id).digest("hex") ||
    rows.filter((r) => r.source === item.source).length !== 1
  )
    return "unmatched_request";

  const [, count, unit, title] = explicit.exec(request.text)!;
  const minutes =
    unit.toLowerCase() === "day"
      ? 1440
      : unit.toLowerCase() === "hour"
        ? 60
        : 1;
  const sent = Date.parse(sentAt),
    received = Date.parse(request.at);
  const due = sent + Number(count) * minutes * 60_000;
  if (
    title.trim() !== item.text ||
    !item.text ||
    item.text.length > 500 ||
    /[\p{Cc}\p{Zl}\p{Zp}]/u.test(item.text) ||
    !Number.isSafeInteger(item.createdAt) ||
    !(
      sent <= received + skew &&
      received <= item.createdAt &&
      item.createdAt < due &&
      due === item.due &&
      Number.isFinite(new Date(due).getTime())
    )
  )
    return "invalid_schedule";
  if (item.status === "scheduled") return "scheduled";
  if (item.status === "canceled") return "canceled";
  if (item.status !== "accepted") return "unconfirmed";

  // A reaction acknowledgment can share the original request's thread.
  const replies = db.messages.filter(
    (m) => m.replyTo === request.id && m.privateKind !== "reaction",
  );
  const ack = replies[0];
  const legacyBody = "Reminder · " + item.text;
  const body = reminderAlert(item.text);
  const sends = db.messages.filter(
    (m) =>
      m.id === "reminder_" + item.source ||
      (m.channel === "photon" &&
        m.direction === "out" &&
        (m.text === body || m.text === legacyBody) &&
        Date.parse(m.at) >= received),
  );
  const reminder = sends[0];
  function accepted(m: Message) {
    return (
      m.direction === "out" &&
      m.channel === "photon" &&
      m.mocked === false &&
      !m.failed &&
      !m.notification &&
      !m.privateKind &&
      !!m.providerId?.trim() &&
      db.messages.filter((other) => other.id === m.id).length === 1 &&
      db.messages.filter((other) => other.providerId === m.providerId)
        .length === 1
    );
  }
  if (
    replies.length !== 1 ||
    !accepted(ack) ||
    (!matchesReminderReceipt(item, ack.text) &&
      ack.text !== `Reminder ${rows.length} set for ${pacific.format(due)}. ${item.text}`)
  )
    return "unmatched_ack";
  if (
    sends.length !== 1 ||
    !accepted(reminder) ||
    reminder.replyTo ||
    reminder.id !== "reminder_" + item.source ||
    (reminder.text !== body && reminder.text !== legacyBody) ||
    new Set([request.id, ack.providerId, reminder.providerId]).size !== 3
  )
    return "unmatched_send";
  if (
    !(
      db.messages.indexOf(request) < db.messages.indexOf(ack) &&
      db.messages.indexOf(ack) < db.messages.indexOf(reminder) &&
      item.createdAt <= Date.parse(ack.at) &&
      Date.parse(ack.at) <= Date.parse(reminder.at) &&
      due <= Date.parse(reminder.at) &&
      Date.parse(reminder.at) <= Date.now()
    )
  )
    return "out_of_order";
  return { request, ack, reminder, sent, due, pin, senderId: pin.senderId };
}
type Evidence = Exclude<ReturnType<typeof evidence>, string>;

const message = z.object({
  id: z.string(),
  projectId: z.string(),
  platform: z.literal("imessage"),
  space: z.object({ id: z.string(), kind: z.literal("direct") }),
  sentBy: z.object({ id: z.string(), kind: z.string() }),
  receivedBy: z.object({ id: z.string() }).optional(),
  addressedTo: z.object({ id: z.string() }).optional(),
  parentMessageId: z.string().optional(),
  content: z.object({ type: z.string(), text: z.string().optional() }),
  createdAt: iso,
  deletedAt: z.string().nullish(),
  status: z.string(),
  timestamps: z
    .object({ deliveredAt: iso.nullish(), dispatchedAt: iso.nullish() })
    .optional(),
});
const page = z.object({
  items: z.array(message),
  nextPageToken: z.string().min(1).optional(),
});
type List = (query: {
  spaceId: string;
  perspectiveUserId: string;
  order: "desc";
  pageSize: number;
  includeDeleted: true;
  pageToken?: string;
}) => Promise<unknown>;

// A lookup by ID alone cannot exclude a second send under a different key.
// Follow the paired chat newest-first through the command, including equal
// timestamps. Photon lists are eventually consistent. Fail closed on gaps.
async function history(e: Evidence, list: List) {
  const { request, ack, reminder, sent, due, pin, senderId } = e;
  const found = new Map<string, z.infer<typeof message>>();
  let previous = Infinity,
    pageToken: string | undefined;
  for (let i = 0; i < 10; i++) {
    const result = page.safeParse(
      await list({
        spaceId: pin.spaceId,
        perspectiveUserId: senderId,
        order: "desc",
        includeDeleted: true,
        pageSize: 100,
        pageToken,
      }),
    ).data;
    if (!result) return "incomplete_history";
    for (const m of result.items) {
      const created = Date.parse(m.createdAt);
      if (
        !(created <= previous) ||
        m.space.id !== pin.spaceId ||
        m.projectId !== config.photon.projectId
      )
        return "incomplete_history";
      previous = created;
      if (created < sent) continue;
      if (
        created > sent &&
        m.sentBy.id === pin.personId &&
        m.status === "received" &&
        m.content.type === "text" &&
        explicit.test(m.content.text?.trim() ?? "")
      )
        return "newer_request";
      if (
        m.sentBy.id === senderId &&
        m.content.type === "text" &&
        ((m.content.text === reminder.text && m.id !== reminder.providerId) ||
          (m.content.text === ack.text && m.id !== ack.providerId))
      )
        return "ambiguous_send";
      if (![request.id, ack.providerId, reminder.providerId].includes(m.id))
        continue;
      if (found.has(m.id) || m.deletedAt != null || m.content.type !== "text")
        return "provider_mismatch";
      found.set(m.id, m);
    }
    if (previous < sent || !result.nextPageToken) break;
    if (i === 9 || pageToken === result.nextPageToken)
      return "incomplete_history";
    pageToken = result.nextPageToken;
  }
  const input = found.get(request.id);
  if (
    !input ||
    input.status !== "received" ||
    Date.parse(input.createdAt) !== sent ||
    input.sentBy.kind !== "human" ||
    input.sentBy.id !== pin.personId ||
    input.receivedBy?.id !== senderId ||
    input.content.text?.trim() !== request.text
  )
    return "provider_mismatch";
  let earliest = sent;
  for (const local of [ack, reminder]) {
    const remote = found.get(local.providerId!);
    if (
      !remote ||
      remote.sentBy.kind !== "agent" ||
      remote.sentBy.id !== senderId ||
      (remote.addressedTo && remote.addressedTo.id !== pin.personId) ||
      (remote.parentMessageId !== undefined &&
        remote.parentMessageId !== local.replyTo) ||
      remote.content.text !== local.text
    )
      return "provider_mismatch";
    const created = Date.parse(remote.createdAt);
    const delivered = Date.parse(remote.timestamps?.deliveredAt ?? "");
    if (
      remote.status !== "delivered" ||
      !(delivered >= created && delivered <= Date.now() + skew)
    )
      return "delivery_unconfirmed";
    if (
      created < Date.parse(local.at) - skew ||
      created < earliest ||
      (local === reminder &&
        (created < due ||
          Date.parse(remote.timestamps?.dispatchedAt ?? remote.createdAt) <
            due))
    )
      return "out_of_order";
    earliest = delivered;
  }
  return "verified";
}

export async function verifyReminder(snapshot: () => DB, list: List) {
  try {
    const local = evidence(snapshot());
    if (typeof local === "string") return local;
    const status = await history(local, list);
    if (
      status === "verified" &&
      !isDeepStrictEqual(local, evidence(snapshot()))
    )
      return "ledger_changed";
    return status;
  } catch {
    return "check_unavailable";
  }
}

async function check() {
  const { apiKey, projectId, mock } = config.photon;
  if (mock || !apiKey || !projectId) return "not_live_or_unpaired";
  const { projects } = new Photon({
    retry: false,
    timeoutMs: 5000,
    headers: {
      Authorization: "Bearer " + apiKey,
      "Photon-Version": "2026-07-01",
    },
  });
  const signal = AbortSignal.timeout(15_000);
  return verifyReminder(read, (query) =>
    projects.listMessages({ path: { id: projectId }, query }, { signal }),
  );
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const status = await check().catch(() => "check_unavailable");
  console.log(JSON.stringify({ status }));
  if (status !== "verified")
    process.exitCode = status === "check_unavailable" ? 2 : 1;
}
