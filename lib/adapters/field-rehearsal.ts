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

const correctionClaim = z.strictObject({
  messageHash: receiptHash,
  webhookHash: receiptHash,
  at: z.int().positive(),
});
const correctionOutcome = z.strictObject({
  messageHash: receiptHash,
  applied: z.literal(true),
  at: z.int().positive(),
});
const questionReceipt = z.strictObject({
  messageHash: receiptHash,
  providerId: id,
  at: z.int().positive(),
});
const practiceClaim = correctionClaim.extend({ questionHash: receiptHash });
const practiceSuccess = practiceClaim.extend({ count: z.literal(1) });
const notificationClaim = practiceClaim.extend({ resultHash: receiptHash });
const notificationReceipt = notificationClaim.extend({ providerId: id });
type Attempt = 1 | 2 | 3;
type Gate = z.infer<typeof rehearsalGate>;

function verifiedResult(
  gate: Gate,
  input: string,
  output: string,
  previousIds: string[],
  previousHooks: string[],
) {
  const claim = practiceClaim.parse(JSON.parse(input));
  const result = practiceSuccess.parse(JSON.parse(output));
  if (
    claim.questionHash !== sha(gate.parent) ||
    claim.questionHash !== result.questionHash ||
    claim.messageHash !== result.messageHash ||
    claim.webhookHash !== result.webhookHash ||
    previousHooks.includes(claim.webhookHash) ||
    previousIds.includes(claim.messageHash) ||
    !(gate.start < claim.at && claim.at <= result.at &&
      result.at < gate.expires && result.at <= Date.now())
  )
    return;
  return result;
}

// Both the signed handler and the notification worker must see the same
// correction, question, owner and invitation, in that order.
function practiceContext(dir: string, attempt: Attempt) {
  const load = (name: string) =>
    fs.readFileSync(path.join(dir, name + ".json"), "utf8");
  const exists = (name: string) => fs.existsSync(path.join(dir, name + ".json"));
  const snapshot = new Map<string, string>();
  const capture = (name: string) => {
    const raw = load(name);
    snapshot.set(name, raw);
    return raw;
  };
  const source = capture("target");
  const t = target.parse(JSON.parse(source));
  const record = correctionClaim.parse(JSON.parse(capture("claim")));
  const observed = correctionOutcome.parse(JSON.parse(capture("outcome")));
  const asked = questionReceipt.parse(JSON.parse(capture("question")));
  const first = rehearsalGate.parse(JSON.parse(capture("practice-gate")));
  const gates = [first];
  for (let n = 2; n <= attempt; n++)
    gates.push(rehearsalGate.parse(JSON.parse(capture("practice-gate-" + n))));
  const g = gates[attempt - 1];
  // A fresh invitation can use the verified correction only if the original
  // invitation expired unused. Never extend or rewrite its authorization.
  const unused = () => !exists("practice-claim") && !exists("practice-result");
  if (
    (attempt > 1 && !unused()) ||
    new Set(gates.map((gate) => gate.parent)).size !== attempt ||
    gates.slice(1).some((gate) =>
      gate.owner !== first.owner ||
      gate.targetHash !== first.targetHash ||
      gate.messageHash !== first.messageHash ||
      gate.start <= first.expires ||
      gate.expires <= gate.start ||
      gate.expires - gate.start > 20 * 60_000)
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
    first.targetHash !== sha(source) ||
    first.parent !== asked.providerId ||
    gates.some(
      ({ parent }) =>
        parent === t.parent ||
        t.retired?.includes(parent) ||
        sha(parent) === g.messageHash,
    ) ||
    [record, observed, asked].some(
      (row) => row.messageHash !== g.messageHash,
    ) ||
    !(
      t.createdAt < record.at &&
      record.at <= observed.at &&
      observed.at <= asked.at &&
      asked.at <= first.start &&
      first.start < first.expires &&
      first.expires <= t.expiresAt &&
      t.expiresAt <= t.createdAt + 3_600_000
    )
  )
    return;
  const blockedIds = [
    g.messageHash, sha(t.parent), ...gates.map((gate) => sha(gate.parent)),
    ...(t.retired ?? []).map(sha),
  ];
  const blockedHooks = [record.webhookHash];
  // A third invitation is a separate test after the confirmed second one.
  // Check the entire prior receipt chain without reopening any old window.
  if (attempt === 3) {
    const input = capture("practice-claim-2");
    const output = capture("practice-result-2");
    const prior = verifiedResult(gates[1], input, output, blockedIds, blockedHooks);
    if (!prior) return;
    const ticket = notificationClaim.parse(
      JSON.parse(capture("practice-confirmation-claim-2")),
    );
    const receipt = notificationReceipt.parse(
      JSON.parse(capture("practice-confirmation-2")),
    );
    if (
      [ticket, receipt].some((entry) =>
        entry.messageHash !== prior.messageHash ||
        entry.webhookHash !== prior.webhookHash ||
        entry.questionHash !== prior.questionHash ||
        entry.resultHash !== sha(output)) ||
      !(prior.at <= ticket.at && ticket.at < gates[1].expires &&
        ticket.at <= receipt.at && receipt.at < g.start) ||
      blockedIds.includes(sha(receipt.providerId)) ||
      sha(receipt.providerId) === prior.messageHash
    )
      return;
    blockedIds.push(prior.messageHash, sha(receipt.providerId));
    blockedHooks.push(prior.webhookHash);
  }
  const unchanged = () =>
    (attempt === 1 || unused()) &&
    Array.from(snapshot).every(([name, value]) => load(name) === value);
  return {
    g, binding, load, exists, unchanged, blockedIds, blockedHooks,
    suffix: t.expectedSuffix,
  };
}

// A one-use, in-memory token binds the third confirmation to this exact
// signed delivery and result. It cannot be recovered at server startup.
const inFlight = new Map<
  symbol,
  { claim: string; output: string; unchanged: () => boolean }
>();

async function practiceLike(
  payload: unknown,
  dir: string,
  webhook: string,
  attempt: Attempt,
) {
  const event = reactionEnvelope.safeParse(payload).data;
  if (!event || !webhook || !fs.existsSync(path.join(dir, "practice-gate.json")))
    return;
  const context = practiceContext(dir, attempt);
  if (!context) return;
  const { g, binding, load, exists, unchanged, blockedIds, blockedHooks, suffix } = context;
  const tag = attempt === 1 ? "" : "-" + attempt;
  const claimName = "practice-claim" + tag;
  const resultName = "practice-result" + tag;
  const { object: m } = event.data;
  if (
    blockedIds.includes(sha(m.id)) ||
    blockedHooks.includes(sha(webhook)) ||
    exists(claimName) ||
    exists(resultName) ||
    (attempt > 1 && (exists("practice-confirmation-claim" + tag) ||
      exists("practice-confirmation" + tag))) ||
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
    unchanged() &&
    eligible(binding, event.data);
  const { simulateOnce } = await import("../autonomy/practice-submit");
  if (!current()) return;
  const applied = await simulateOnce(suffix);
  if (!current()) return;
  const output = JSON.stringify({
    ...marker,
    at: Date.now(),
    count: applied === true ? 1 : 0,
  });
  publish(dir, resultName + ".json", output);
  if (attempt === 1 || applied !== true) return;
  const { notifyPracticeSuccess } = await import("./practice-confirmation");
  if (attempt === 2) return notifyPracticeSuccess();
  const token = Symbol();
  inFlight.set(token, { claim, output, unchanged });
  try {
    await notifyPracticeSuccess(token);
  } finally {
    inFlight.delete(token);
  }
}

// Only the second test supports catch-up. A timeout leaves a durable claim
// in place even if no provider receipt was returned.
export function claimPracticeConfirmation(token?: symbol) {
  const active = token === undefined ? undefined : inFlight.get(token);
  if (token !== undefined && !inFlight.delete(token)) return;
  const attempt = active ? 3 : 2;
  const confirmationClaim = "practice-confirmation-claim-" + attempt;
  const confirmation = "practice-confirmation-" + attempt;
  const claimName = "practice-claim-" + attempt;
  const resultName = "practice-result-" + attempt;
  const dir = path.join(config.dataDir, "field-rehearsal");
  if (
    !fs.existsSync(path.join(dir, resultName + ".json")) ||
    fs.existsSync(path.join(dir, confirmationClaim + ".json")) ||
    fs.existsSync(path.join(dir, confirmation + ".json"))
  )
    return;
  const context = practiceContext(dir, attempt);
  if (!context) return;
  const { g, load, exists, unchanged, blockedIds, blockedHooks } = context;
  const input = load(claimName);
  const output = load(resultName);
  if (active && (active.claim !== input || active.output !== output || !active.unchanged()))
    return;
  const result = verifiedResult(g, input, output, blockedIds, blockedHooks);
  const now = Date.now();
  if (!result || now >= g.expires) return;
  const db = read();
  const pin = db.photonSpace;
  if (
    !pin?.senderId || !pin.spaceId || !pin.personId ||
    pin.senderId === pin.personId || pairing(db) !== g.owner ||
    !config.photon.apiKey.trim() || !config.photon.webhookSecret.trim() ||
    config.photon.mock || process.env.FAMILY_OFFLINE === "1"
  )
    return;
  const marker = {
    messageHash: result.messageHash,
    webhookHash: result.webhookHash,
    questionHash: result.questionHash,
    resultHash: sha(output),
    ...(active && { source: "webhook" }),
  };
  const ticket = JSON.stringify({ ...marker, at: now });
  publish(dir, confirmationClaim + ".json", ticket);
  const current = () =>
    load(confirmationClaim) === ticket &&
    !exists(confirmation) &&
    unchanged() &&
    load(claimName) === input &&
    load(resultName) === output &&
    pairing(read()) === g.owner;
  if (!current() || Date.now() >= g.expires) return;
  return {
    senderId: pin.senderId,
    spaceId: pin.spaceId,
    questionHash: marker.questionHash,
    save(providerId: string) {
      if (
        !id.safeParse(providerId).success || blockedIds.includes(sha(providerId)) ||
        sha(providerId) === result.messageHash || !current()
      ) return;
      publish(
        dir,
        confirmation + ".json",
        JSON.stringify({ ...marker, providerId, at: Date.now() }),
      );
    },
  };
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
    // Old and new test bubbles are never live approvals, even after expiry.
    for (const n of [2, 3] as const) {
      const receipt = path.join(dir, "practice-confirmation-" + n + ".json");
      if (
        fs.existsSync(receipt) &&
        JSON.parse(fs.readFileSync(receipt, "utf8"))?.providerId === parent
      )
        return true;
    }
    for (const n of [3, 2] as const) {
      const gate = path.join(dir, "practice-gate-" + n + ".json");
      if (
        fs.existsSync(gate) &&
        JSON.parse(fs.readFileSync(gate, "utf8"))?.parent === parent
      ) {
        if (verifiedWebhookId)
          await practiceLike(payload, dir, verifiedWebhookId, n);
        return true;
      }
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
        await practiceLike(payload, dir, verifiedWebhookId, 1);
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
