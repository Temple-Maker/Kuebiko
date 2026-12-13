// Correlate a completed browser task with provider records by immutable IDs.
// Run only from the local audit CLI. Never print messages, provider IDs or URLs.
import { z } from "zod";
import type { DB, Message, Run } from "../store";
import { approvalPrompt } from "../trust/approvals";
import { parseApprovalReply } from "./webhooks";
import { assess } from "../agent/feedback";
import { orderedSpans } from "../agent/recap";
import { booking, form, isCare } from "../care/types";

const personalMessage = z.object({
  id: z.string(),
  projectId: z.string(),
  platform: z.literal("imessage"),
  createdAt: z.string(),
  deletedAt: z.null().optional(),
  status: z.string(),
  space: z.object({ id: z.string(), kind: z.literal("direct") }),
  sentBy: z.object({ id: z.string(), kind: z.string() }),
  receivedBy: z.object({ id: z.string() }).optional(),
  content: z.object({ type: z.literal("text"), text: z.string() }),
  timestamps: z.object({ deliveredAt: z.string().nullish() }).optional(),
});
const traceSchema = z.object({
  trace_id: z.string(),
  session_id: z.string(),
  spans: z.array(
    z.object({
      name: z.string(),
      span_kind: z.string(),
      span_start_time: z.string(),
      output: z.string().optional().catch(undefined),
    }),
  ),
});
const milestones = [
  "florence.review",
  "florence.asked",
  "florence.approved",
  "browser.commit",
  "florence.verified",
];
export function verifyPhoneTrace(run: Run, raw: unknown) {
  const trace = traceSchema.safeParse(raw).data;
  if (
    !trace ||
    trace.trace_id !== run.traceId ||
    trace.session_id !== run.id ||
    !run.summary
  )
    return false;
  if (run.primitiveSource) {
    const event = run.steps.filter((s) => s.tool === "primitive");
    const spans = trace.spans.filter((s) => s.name === "florence.primitive");
    if (event.length !== 1 || spans.length !== 1 ||
        typeof event[0].output !== "string" ||
        (run.primitiveSource === "verified") !== event[0].output.startsWith("I checked the original email in Primitive") ||
        ![event[0].output, JSON.stringify(event[0].output)].includes(spans[0].output || "")) return false;
  }
  const important = trace.spans.filter(
    (s) => milestones.includes(s.name) || s.name === "florence.stopped",
  );
  if (important.some((s) => !Number.isFinite(Date.parse(s.span_start_time))))
    return false;
  const seq = orderedSpans(important);
  const verified = seq.at(-1)?.output;
  return (
    seq.map((s) => s.name).join("/") === milestones.join("/") &&
    (verified === run.summary || verified === JSON.stringify(run.summary)) &&
    trace.spans.some((s) => s.name === "notte.observe") &&
    trace.spans.some((s) => s.span_kind === "LLM" && s.name.startsWith("chat "))
  );
}
export type GetMessage = (id: string) => Promise<unknown>;
const messageId = (m: Message) => (m.direction === "in" ? m.id : m.providerId);

// Starting a run or a new demo clears the dialog. A pending choice therefore
// supersedes any earlier run of the requested kind, even before reservation.
export function currentPhoneTask(db: DB, chore: string) {
  const stage = db.careDialog?.stage;
  const choicePending =
    (chore === booking && (stage === "slot" || stage === "task")) ||
    (chore === form &&
      (stage === "which" || stage === "details" || stage === "task"));
  const run = choicePending
    ? undefined
    : db.runs.findLast(
        (r) =>
          r.userId === "me" &&
          r.choreId === chore &&
          (r.scenario ?? 0) === (db.scenarios.me ?? 0),
      );
  return { run, choicePending };
}

// Photon creates inbound messages before local receipt and outbound messages
// after the local send attempt. Allow clock skew only across those boundaries.
const photonClockSkewMs = 2_000;

export async function verifyConversation(
  db: DB,
  run: Run,
  project: string,
  lookup: GetMessage,
) {
  const target = db.photonSpace,
    ids = run.photonRequestIds;
  if (!target?.personId || !target.senderId || !target.spaceId || !project)
    return "unpaired";
  if (
    !ids?.length ||
    ids.length > 24 ||
    (isCare(run.choreId) && ids.length < 2)
  )
    return "incomplete_request";
  if (
    run.userId !== "me" ||
    currentPhoneTask(db, run.choreId).run?.id !== run.id ||
    run.status !== "succeeded" ||
    !run.endedAt ||
    !run.viewerUrl ||
    run.mode !== "notte" ||
    !run.modelUsed ||
    run.worker !== "smol"
  )
    return "unverified_run";
  const approvals = db.approvals.filter((a) => a.runId === run.id);
  const decision = approvals[0],
    receipt = run.careReceipt || run.receipt;
  if (
    !decision?.photonReplyId ||
    decision.decidedBy !== "photon" ||
    !receipt ||
    !assess(run, approvals).outcomeVerified
  )
    return "unverified_decision";
  function one(predicate: (m: Message) => boolean) {
    const list = db.messages.filter(
      (m) => m.channel === "photon" && predicate(m),
    );
    return list.length === 1 ? list[0] : undefined;
  }
  const inbound = (id: string) =>
    one((m) => m.direction === "in" && m.id === id);
  const notification = (purpose: "approval" | "result") =>
    one(
      (m) =>
        m.direction === "out" &&
        !m.replyTo &&
        m.notification?.runId === run.id &&
        m.notification.purpose === purpose,
    );
  const ask = notification("approval"),
    result = notification("result"),
    answer = inbound(decision.photonReplyId);
  const reply = answer && parseApprovalReply(answer.text);
  if (
    !ask ||
    ask.text !== approvalPrompt(decision, run) ||
    !result ||
    result.text !== run.summary ||
    !answer ||
    !reply?.approve ||
    (reply.id && !decision.id.endsWith(reply.id))
  )
    return "unmatched_messages";
  const chain: Message[] = [];
  for (let i = 0; i < ids.length; i++) {
    const input = inbound(ids[i]);
    if (!input) return "incomplete_request";
    chain.push(input);
    if (i < ids.length - 1) {
      const question = one(
        (m) => m.direction === "out" && m.replyTo === ids[i],
      );
      if (!question) return "missing_question";
      chain.push(question);
    }
  }
  // The host and worker share the ledger clock. Events can share a millisecond.
  const stepAt = (tool: string) => run.steps.find((s) => s.tool === tool)?.at;
  const timeline = [
    ...chain.map((m) => m.at),
    run.startedAt,
    stepAt("review"),
    decision.createdAt,
    stepAt("asked"),
    ask.at,
    answer.at,
    decision.decidedAt,
    stepAt("approved"),
    decision.usedAt,
    receipt.at,
    stepAt("verified"),
    run.endedAt,
    result.at,
  ].map((at) => Date.parse(at ?? ""));
  if (
    timeline.some(
      (at, i) => !Number.isFinite(at) || (i > 0 && at < timeline[i - 1]),
    )
  )
    return "out_of_order";

  chain.push(ask, answer, result);
  const unique = new Set(chain.map(messageId));
  if (
    unique.size !== chain.length ||
    chain.some(
      (m, i) =>
        !messageId(m) ||
        m.failed ||
        m.mocked ||
        (m.direction === "out" && m.mocked !== false) ||
        (i && db.messages.indexOf(m) <= db.messages.indexOf(chain[i - 1])),
    )
  )
    return "unconfirmed_chain";
  let previous = -Infinity;
  for (const m of chain) {
    const id = messageId(m)!;
    const remote = personalMessage.safeParse(await lookup(id)).data;
    if (
      !remote ||
      remote.id !== id ||
      remote.projectId !== project ||
      remote.space.id !== target.spaceId ||
      (m.direction === "in"
        ? remote.content.text.trim()
        : remote.content.text) !== m.text
    )
      return "provider_mismatch";
    const created = Date.parse(remote.createdAt);
    if (!(created >= previous)) return "out_of_order";
    const local = Date.parse(m.at);
    if (m.direction === "in") {
      if (created > local + photonClockSkewMs) return "out_of_order";
      if (
        remote.status !== "received" ||
        remote.sentBy.kind !== "human" ||
        remote.sentBy.id !== target.personId ||
        remote.receivedBy?.id !== target.senderId
      )
        return "wrong_sender";
      if (
        m === answer &&
        !(
          created >= Date.parse(decision.createdAt) &&
          created < Date.parse(decision.expiresAt)
        )
      )
        return "stale_reply";
      previous = created;
    } else {
      if (created < local - photonClockSkewMs) return "out_of_order";
      if (
        remote.sentBy.kind !== "agent" ||
        remote.sentBy.id !== target.senderId
      )
        return "wrong_line";
      const delivered = Date.parse(remote.timestamps?.deliveredAt || "");
      if (remote.status !== "delivered" || !(delivered >= created))
        return "delivery_unconfirmed";
      previous = delivered;
    }
  }
  return "verified";
}
