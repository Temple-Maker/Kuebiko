import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { config } from "../config";
import { pairing } from "../personal/tasks";
import { read } from "../store";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,180}$/);
const time = z.iso.datetime({ offset: true });
const target = z.strictObject({
  parent: id,
  retired: z.array(id).max(8).optional(),
  expectedSuffix: z
    .string()
    .regex(/^01[0-9]{2}$/)
    .optional(),
  askAfterCorrection: z.literal(true).optional(),
  owner: z.string().regex(/^[a-f0-9]{64}$/),
  createdAt: z.int().nonnegative(),
  expiresAt: z.int().positive(),
});
const entity = {
  id,
  projectId: id.optional(),
  platform: z.literal("imessage").optional(),
};
const agent = z.object({ ...entity, kind: z.literal("agent").optional() });
const envelope = z.object({
  type: z.literal("message.received"),
  data: z.object({
    projectId: id,
    object: z.object({
      id,
      parentMessageId: id,
      projectId: id.optional(),
      platform: z.literal("imessage"),
      status: z.literal("received").optional(),
      deletedAt: z.null().optional(),
      createdAt: time,
      timestamps: z.object({ receivedAt: time }).optional(),
      space: z.object({
        ...entity,
        kind: z.literal("direct"),
        participantIds: z.array(id).length(2).optional(),
      }),
      sentBy: z.object({ ...entity, kind: z.literal("human") }),
      receivedBy: agent,
      addressedTo: agent.optional(),
      content: z.strictObject({
        type: z.literal("text"),
        format: z.literal("plain").optional(),
        text: z.string().max(32),
        metadata: z.record(z.string(), z.unknown()).optional(),
      }),
    }),
  }),
});

function eligible(
  t: z.infer<typeof target>,
  data:
    | z.infer<typeof envelope>["data"]
    | z.infer<typeof reactionEnvelope>["data"],
) {
  const db = read();
  const pin = db.photonSpace;
  const m = data.object;
  const ids = m.space.participantIds;
  const sent = Date.parse(m.createdAt);
  const received = m.timestamps ? Date.parse(m.timestamps.receivedAt) : sent;
  const now = Date.now();
  const fresh = (at: number) =>
    at > t.createdAt && at > now - 300_000 && at <= now;
  return (
    t.expiresAt <= t.createdAt + 3_600_000 &&
    now < t.expiresAt &&
    fresh(sent) &&
    fresh(received) &&
    Math.abs(sent - received) <= 10_000 &&
    t.parent === m.parentMessageId &&
    t.parent !== m.id &&
    !config.photon.mock &&
    data.projectId === config.photon.projectId &&
    [m, m.space, m.sentBy, m.receivedBy, m.addressedTo].every(
      (v) => v?.projectId === undefined || v.projectId === data.projectId,
    ) &&
    !!pin &&
    pin.senderId !== pin.personId &&
    pairing(db) === t.owner &&
    pin.personId === m.sentBy.id &&
    pin.senderId === m.receivedBy.id &&
    (!m.addressedTo || m.addressedTo.id === pin.senderId) &&
    pin.spaceId === m.space.id &&
    (!ids || (ids.includes(pin.personId) && ids.includes(pin.senderId))) &&
    !db.messages.some((row) => row.id === m.id || row.providerId === m.id)
  );
}

// Publish a fully written private file without replacing an existing claim.
// A crash after publication leaves the rehearsal consumed, even with no outcome.
function publish(dir: string, name: string, json: string) {
  const tmp = path.join(dir, "." + randomUUID());
  try {
    fs.writeFileSync(tmp, json, { flag: "wx", mode: 0o600, flush: true });
    fs.linkSync(tmp, path.join(dir, name));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

// Only a second, explicit opt-in can enable the offline demonstration.
// This handler has no path to ordinary approvals, jobs or a form URL.
const reactionEnvelope = envelope.extend({
  data: envelope.shape.data.extend({
    object: envelope.shape.data.shape.object.extend({
      content: z.object({
        type: z.literal("reaction"),
        kind: z.literal("native"),
        reaction: z.literal("like"),
        text: z.never().optional(),
        action: z.never().optional(),
      }),
    }),
  }),
});
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const receiptHash = z.string().regex(/^[0-9a-f]{64}$/);
const rehearsalGate = z.strictObject({
  parent: id,
  owner: receiptHash,
  start: z.int().positive(),
  expires: z.int().positive(),
  targetHash: receiptHash,
  messageHash: receiptHash,
});

async function practiceLike(
  payload: unknown,
  dir: string,
  webhook: string,
  attempt: "original" | "fresh",
) {
  const load = (name: string) =>
    fs.readFileSync(path.join(dir, name + ".json"), "utf8");
  const exists = (name: string) => fs.existsSync(path.join(dir, name + ".json"));
  const event = reactionEnvelope.safeParse(payload).data;
  if (!event || !webhook || !exists("practice-gate")) return;
  const fresh = attempt === "fresh";
  const claimName = fresh ? "practice-claim-2" : "practice-claim";
  const resultName = fresh ? "practice-result-2" : "practice-result";
  const names = ["target", "claim", "outcome", "question", "practice-gate"];
  if (fresh) names.push("practice-gate-2");
  const raw = names.map(load);
  const [initial, record, observed, asked, armed, renewed] = raw.map((s) =>
    JSON.parse(s),
  );
  const t = target.parse(initial),
    first = rehearsalGate.parse(armed),
    g = fresh ? rehearsalGate.parse(renewed) : first;
  const { object: m } = event.data;
  // A fresh invitation can use the verified correction only if the original
  // invitation expired unused. Never extend or rewrite its authorization.
  const unused = () => !exists("practice-claim") && !exists("practice-result");
  if (
    fresh &&
    (g.owner !== first.owner ||
      g.targetHash !== first.targetHash ||
      g.messageHash !== first.messageHash ||
      g.parent === first.parent ||
      g.start <= first.expires ||
      g.expires <= g.start ||
      g.expires - g.start > 20 * 60_000 ||
      !unused())
  )
    return;
  const binding = {
    ...t,
    parent: g.parent,
    createdAt: g.start,
    expiresAt: g.expires,
  };
  if (
    !t.askAfterCorrection ||
    !t.expectedSuffix ||
    first.owner !== t.owner ||
    first.targetHash !== sha(raw[0]) ||
    first.parent !== asked.providerId ||
    [first.parent, g.parent].some(
      (parent) =>
        parent === t.parent ||
        t.retired?.includes(parent) ||
        sha(parent) === g.messageHash,
    ) ||
    m.id === t.parent ||
    m.id === first.parent ||
    !receiptHash.safeParse(record.webhookHash).success ||
    [record, observed, asked].some(
      (row) => row.messageHash !== g.messageHash,
    ) ||
    observed.applied !== true ||
    ![record.at, observed.at, asked.at].every(Number.isSafeInteger) ||
    !(
      t.createdAt < record.at &&
      record.at <= observed.at &&
      observed.at <= asked.at &&
      asked.at <= first.start &&
      first.start < first.expires &&
      first.expires <= t.expiresAt &&
      t.expiresAt <= t.createdAt + 3_600_000
    ) ||
    sha(m.id) === g.messageHash ||
    sha(webhook) === record.webhookHash ||
    exists(claimName) ||
    exists(resultName) ||
    !eligible(binding, event.data)
  )
    return;
  const marker = {
    messageHash: sha(m.id),
    webhookHash: sha(webhook),
    questionHash: sha(g.parent),
  };
  const claim = JSON.stringify({ ...marker, at: Date.now() });
  publish(dir, claimName + ".json", claim);
  const current = () =>
    load(claimName) === claim &&
    !exists(resultName) &&
    (!fresh || unused()) &&
    names.every((name, i) => load(name) === raw[i]) &&
    eligible(binding, event.data);
  const { simulateOnce } = await import("../autonomy/practice-submit");
  if (!current()) return;
  const applied = await simulateOnce(t.expectedSuffix);
  if (current())
    publish(
      dir,
      resultName + ".json",
      JSON.stringify({
        ...marker,
        at: Date.now(),
        count: applied === true ? 1 : 0,
      }),
    );
}

// Called after webhook signature verification, before recording any message.
// Match the parent first. Even invalid and late replies to it stay private.
export async function consumeRehearsal(
  payload: unknown,
  apply: (digits: string) => Promise<boolean>,
  verifiedWebhookId?: string,
): Promise<boolean> {
  const parent = (
    payload as { data?: { object?: { parentMessageId?: unknown } } } | null
  )?.data?.object?.parentMessageId;
  if (typeof parent !== "string" || !parent) return false;
  const dir = path.join(config.dataDir, "field-rehearsal");
  const file = path.join(dir, "target.json");
  let raw: string;
  try {
    // Keep even late, duplicate and non-reaction replies to this exact
    // question out of ordinary chat, including if the old records are gone.
    const freshGate = path.join(dir, "practice-gate-2.json");
    if (
      fs.existsSync(freshGate) &&
      JSON.parse(fs.readFileSync(freshGate, "utf8"))?.parent === parent
    ) {
      if (verifiedWebhookId)
        await practiceLike(payload, dir, verifiedWebhookId, "fresh");
      return true;
    }
  } catch {
    return true;
  }
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch (error) {
    // With no target configured, ordinary threaded replies pass through.
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  try {
    const stored = JSON.parse(raw);
    // A practice question never becomes a real form authorization. Its
    // provider ID is kept outside the live conversation and approval ledger.
    const questionPath = path.join(dir, "question.json");
    if (
      fs.existsSync(questionPath) &&
      JSON.parse(fs.readFileSync(questionPath, "utf8")).providerId === parent
    ) {
      if (verifiedWebhookId)
        await practiceLike(payload, dir, verifiedWebhookId, "original");
      return true;
    }
    if (Array.isArray(stored?.retired) && stored.retired.includes(parent))
      return true;
    if (stored?.parent !== parent) return false;
    const t = target.safeParse(stored).data;
    const data = envelope.safeParse(payload).data?.data;
    if (!t || !data || !eligible(t, data)) return true;

    // Accept a single reserved fictional US number. Never extract digits
    // from prose or persist the field value, including in errors.
    const suffix =
      /^ *(?:\+?1[ .-]?)?(?:\(202\)|202)[ .-]?555[ .-]?(01[0-9]{2}) *$/.exec(
        data.object.content.text,
      )?.[1];
    if (
      !suffix ||
      (t.expectedSuffix && t.expectedSuffix !== suffix) ||
      fs.existsSync(path.join(dir, "claim.json")) ||
      fs.existsSync(path.join(dir, "outcome.json"))
    )
      return true;
    const messageHash = createHash("sha256")
      .update(data.object.id)
      .digest("hex");
    const webhookHash =
      t.askAfterCorrection && verifiedWebhookId
        ? createHash("sha256").update(verifiedWebhookId).digest("hex")
        : undefined;
    const claim = JSON.stringify({ messageHash, webhookHash, at: Date.now() });
    publish(dir, "claim.json", claim);
    if (fs.readFileSync(file, "utf8") !== raw || !eligible(t, data))
      return true;

    let applied = false;
    try {
      applied = (await apply("202555" + suffix)) === true;
    } catch {
      // A thrown error may contain the private input. Never log it or retry.
    }
    if (
      fs.readFileSync(path.join(dir, "claim.json"), "utf8") === claim &&
      fs.readFileSync(file, "utf8") === raw
    ) {
      publish(
        dir,
        "outcome.json",
        JSON.stringify({ messageHash, at: Date.now(), applied }),
      );
      // Off by default. Only an explicitly armed, one-time fictional
      // correction can trigger this message, while still paired and fresh.
      if (
        applied &&
        webhookHash &&
        t.askAfterCorrection &&
        t.expectedSuffix &&
        !fs.existsSync(questionPath) &&
        eligible(t, data)
      ) {
        const { sendPracticeQuestion } = await import("./practice-question");
        if (fs.readFileSync(file, "utf8") !== raw || !eligible(t, data))
          return true;
        const providerId = await sendPracticeQuestion(t.owner, messageHash);
        if (providerId)
          publish(
            dir,
            "question.json",
            JSON.stringify({ messageHash, at: Date.now(), providerId }),
          );
      }
    }
  } catch {
    // An unreadable target, lost claim race or storage failure must never
    // fall through to chat logging or a second application attempt.
  }
  return true;
}
