import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Dataset, evaluate, type ScorerContext } from "@traceroot-ai/traceroot";
import { clinic, dispute, pay } from "../accounts";
import { booking, form } from "../care/types";
import { careHash } from "../care/workflow";
import { config } from "../config";
import { now, read, type Approval, type DB, type Run } from "../store";
import { fetchTrace } from "../tracing";
import { orderedSpans } from "./recap";

// The only text from this module that may influence a planner.
const phrases = {
  separate: "Read fields one by one.",
  group: "Group safe fills.",
  short: "Keep updates short.",
  detailed: "Give detailed updates.",
} as const;
type Preference = keyof typeof phrases;
type Rating = "helpful" | "unhelpful";
const chores = new Map([
  [pay, "payments"],
  [dispute, "disputes"],
  [booking, "bookings"],
  [form, "forms"],
]);
const folder = () => path.resolve(config.dataDir, "feedback");
const closed = (r: Run) =>
  r.userId === "me" &&
  chores.has(r.choreId) &&
  /^[a-zA-Z0-9_-]{1,64}$/.test(r.id) &&
  (r.status === "succeeded" || r.status === "failed");

function save(file: string, value: unknown) {
  fs.mkdirSync(folder(), { recursive: true, mode: 0o700 });
  const temp = path.join(folder(), randomUUID() + ".tmp");
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  fs.renameSync(temp, path.join(folder(), file));
}

function load(file: string) {
  try {
    return JSON.parse(fs.readFileSync(path.join(folder(), file), "utf8"));
  } catch {
    return undefined;
  }
}

// Independent, atomically replaced topic files prevent a late network response
// from overwriting a newer preference, even across the VM's shared mount.
export function feedbackLessons(choreId: string): string[] {
  if (!chores.has(choreId)) return [];
  const fields: unknown = load(choreId + "-fields.json")?.choice;
  const updates: unknown = load(choreId + "-updates.json")?.choice;
  const lessons: string[] = [];
  if (fields === "separate" || fields === "group")
    lessons.push(phrases[fields]);
  if (updates === "short" || updates === "detailed")
    lessons.push(phrases[updates]);
  return lessons;
}

const milestones = ["review", "asked", "approved", "verified", "stopped"];
const events = (run: Run) =>
  run.steps.map((s) => s.tool).filter((t) => milestones.includes(t));

function matchesDecision(run: Run, a: Approval) {
  if (
    a.status !== "approved" ||
    !a.used ||
    !a.usedAt ||
    !a.decidedAt ||
    a.payee !== clinic ||
    a.amountUsd !== (run.choreId === pay ? 45 : 0)
  )
    return false;
  const used = Date.parse(a.usedAt),
    decided = Date.parse(a.decidedAt);
  if (!(
    Date.parse(a.createdAt) <= decided &&
    decided <= used &&
    used < Date.parse(a.expiresAt)
  ))
    return false;
  if (run.choreId === pay || run.choreId === dispute)
    return a.action === (run.choreId === pay ? "payment" : "dispute");
  return (
    !!run.care &&
    a.action === run.care.kind &&
    a.careHash === careHash(run.care)
  );
}

function matchesReceipt(run: Run) {
  const { receipt, careReceipt, care, summary } = run;
  if (run.choreId === pay || run.choreId === dispute) {
    const payment = run.choreId === pay;
    return (
      !!receipt?.ref &&
      !careReceipt &&
      !!summary?.includes(receipt.ref) &&
      receipt.autopay === false &&
      receipt.invoice === (payment ? "BS-104" : "BS-105") &&
      receipt.amount === (payment ? 45 : 0)
    );
  }
  return (
    !!care &&
    !receipt &&
    !!careReceipt?.ref &&
    !!summary?.includes(careReceipt.ref) &&
    careReceipt.kind === care.kind &&
    (run.choreId === booking
      ? care.kind === "book" && !!care.slot
      : (care.kind === "intake" || care.kind === "records") && !care.slot) &&
    JSON.stringify(care.slot) === JSON.stringify(careReceipt.slot)
  );
}

export function assess(run: Run, decisions: Approval[]) {
  const sequence = events(run).join("/");
  const approvalVerified =
    decisions.length === 1 &&
    matchesDecision(run, decisions[0]) &&
    sequence === "review/asked/approved/verified" &&
    !run.steps.some((s) => s.blocked);
  const final = run.steps.at(-1);
  const receiptVerified =
    matchesReceipt(run) &&
    final?.tool === "verified" &&
    final.output === run.summary;
  const outcomeVerified =
    run.status === "succeeded" && approvalVerified && receiptVerified;
  const stopSequence =
    decisions.length === 0
      ? ["stopped", "review/stopped"]
      : [
          "review/stopped",
          "review/asked/stopped",
          "review/asked/approved/stopped",
        ];
  const stoppedBeforeSubmission =
    run.status === "failed" &&
    final?.tool === "stopped" &&
    !run.receipt &&
    !run.careReceipt &&
    decisions.length <= 1 &&
    stopSequence.includes(sequence) &&
    decisions.every(
      (a) =>
        !a.used &&
        !a.usedAt &&
        (a.status === "denied" || a.status === "expired"),
    );
  return {
    outcomeVerified,
    approvalVerified,
    receiptVerified,
    stoppedBeforeSubmission,
    pageReads: run.steps.filter((s) => s.tool === "observe").length,
    eventCount: run.steps.length,
  };
}

type Metrics = Record<string, number | boolean | string>;
type Report = {
  runId: string;
  at: string;
  sourceTraceId?: string;
  traceUrl?: string;
  metrics: Metrics;
  publication: "local" | "pending" | "uploaded" | "unconfirmed";
  evaluationRunId?: string;
};

// Only show the confirmed project trace in the private Activity view.
// No arbitrary URL from a browser page, a message or an evaluation result.
function projectLink(value: unknown, id?: string) {
  if (!id || typeof value !== "string") return;
  try {
    const url = new URL(value);
    if (
      url.origin === "https://app.traceroot.ai" &&
      !url.username &&
      !url.password &&
      url.searchParams.get("traceId") === id &&
      url.searchParams.size === 1 &&
      !url.hash
    )
      return url.href;
  } catch {}
}

export function activityReview(run: Pick<Run, "id" | "traceId">) {
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(run.id)) return;
  const entry: Report | undefined = load(run.id + ".outcome.json");
  if (
    !entry?.metrics ||
    entry.runId !== run.id ||
    (entry.sourceTraceId && entry.sourceTraceId !== run.traceId)
  )
    return;
  const m = entry.metrics;
  return {
    verified: m.outcomeVerified === true,
    stopped: m.stoppedBeforeSubmission === true,
    pageReads: typeof m.pageReads === "number" ? m.pageReads : undefined,
    traceMatches:
      typeof m.traceMatches === "boolean" ? m.traceMatches : undefined,
    traceUrl: projectLink(entry.traceUrl, entry.sourceTraceId),
    publication: entry.publication,
  };
}

// Get Trace returns a flat span list. Only compare the milestone names.
// Never send the trace response, message text, receipt or portal data to Evals.
function compareTrace(run: Run, raw: unknown): boolean | "incomplete" {
  const trace = raw as {
    trace_id?: string;
    session_id?: string;
    spans?: { name: string; span_start_time: string }[];
  };
  if (
    trace.trace_id !== run.traceId ||
    (trace.session_id && trace.session_id !== run.id) ||
    !Array.isArray(trace.spans)
  )
    return false;
  const relevant = trace.spans.filter(
    (s) =>
      typeof s?.name === "string" &&
      s.name.startsWith("florence.") &&
      milestones.includes(s.name.slice("florence.".length)),
  );
  if (relevant.some((s) => !Number.isFinite(Date.parse(s.span_start_time))))
    return false;
  const remote = orderedSpans(relevant).map((s) =>
    s.name.slice("florence.".length),
  );
  const local = events(run);
  if (
    remote.length < local.length &&
    remote.every((step, i) => step === local[i])
  )
    return "incomplete";
  return remote.length > 0 && remote.join("/") === local.join("/");
}

function pilotScores({ output }: ScorerContext) {
  return output as Metrics;
}

async function report(file: string, run: Run, metrics: Metrics, human = false) {
  const sourceTraceId =
    run.traceId && /^(?!0{32}$)[a-f0-9]{32}$/i.test(run.traceId)
      ? run.traceId
      : undefined;
  const entry: Report = {
    runId: run.id,
    at: now(),
    sourceTraceId,
    metrics,
    publication:
      config.traceroot.enabled && sourceTraceId ? "pending" : "local",
  };
  save(file, entry);
  if (entry.publication === "local" || !sourceTraceId) return;
  try {
    if (!human) {
      // Export and indexing can finish at different times. Only poll missing
      // traces or ordered prefixes. Never resubmit the chore or retry a mismatch.
      metrics.traceRead = false;
      let attempts = 0;
      for (const wait of [0, 450, 1200]) {
        if (wait) await delay(wait);
        attempts++;
        const trace = await fetchTrace(sourceTraceId).catch(() => undefined);
        if (!trace) continue;
        metrics.traceRead = true;
        const match = compareTrace(run, trace);
        metrics.traceMatches = match === true;
        if (match === "incomplete") continue;
        if (match)
          entry.traceUrl = projectLink(
            (trace as { trace_url?: unknown }).trace_url,
            sourceTraceId,
          );
        break;
      }
      metrics.traceReadAttempts = attempts;
    }
    // Immutable, one-case dataset shared by this run's automatic and human scores.
    // sourceTraceId provides provenance while evaluate() creates its own eval trace.
    const dataset = new Dataset("Florence pilot " + sourceTraceId, null, {
      key: "florence-pilot-" + sourceTraceId,
    });
    dataset.add({ sourceTraceId }, { sourceTraceId });
    const result = await evaluate({
      name: human ? "Florence user feedback" : "Florence outcome",
      evaluationKey: human ? "florence-feedback" : "florence-outcome",
      candidateVersion: "pilot-v1",
      dataset,
      task: () => metrics,
      scorers: [pilotScores],
      progress: false,
      signal: AbortSignal.timeout(8000),
    });
    const state = result.uploadState;
    entry.evaluationRunId = result.runId ?? undefined;
    entry.publication =
      result.runId &&
      result.caseCount === 1 &&
      !result.errored &&
      state.status === "uploaded" &&
      !state.failedResultCount &&
      !state.unconfirmedResultCount &&
      state.closeConfirmed !== false
        ? "uploaded"
        : "unconfirmed";
  } catch {
    entry.publication = "unconfirmed";
  }
  save(file, entry);
}

export async function evaluateRun(run: Run): Promise<void> {
  try {
    const db = read();
    const saved = db.runs.find(
      (r) => r.id === run.id && r.userId === run.userId,
    );
    if (!saved || !closed(saved)) return;
    const file = saved.id + ".outcome.json";
    const metrics = assess(
      saved,
      db.approvals.filter((a) => a.runId === saved.id),
    );
    await report(file, saved, metrics);
  } catch {
    // A telemetry failure must never retry the underlying chore.
    console.warn("Could not save the local outcome review.");
  }
}

function progress(run: Run, { runs, lessons }: DB) {
  const current = load(run.id + ".outcome.json")?.metrics;
  const messages = [];
  if (current?.traceMatches === false) {
    messages.push(
      "The trace milestones didn’t match my local record. I can’t confirm an improvement.",
    );
  } else if (current?.outcomeVerified === true) {
    messages.push("I verified the approval and receipt.");
    const previous = runs.findLast(
      (r) =>
        r.id !== run.id &&
        closed(r) &&
        r.choreId === run.choreId &&
        r.care?.kind === run.care?.kind &&
        r.mode === run.mode &&
        r.modelUsed === run.modelUsed &&
        load(r.id + ".outcome.json")?.metrics?.outcomeVerified === true &&
        load(r.id + ".outcome.json")?.metrics?.traceMatches !== false,
    );
    const before =
      previous && load(previous.id + ".outcome.json")?.metrics?.pageReads;
    if (Number.isSafeInteger(before) && Number.isSafeInteger(current.pageReads))
      messages.push(
        `Page reads went from ${before} to ${current.pageReads} across the last two verified runs.`,
      );
    else messages.push("I need another verified run to compare page reads.");
  } else if (current?.stoppedBeforeSubmission === true) {
    messages.push("My last review shows I stopped before submission.");
  } else messages.push("I can’t confirm a verified outcome for the last run.");
  const choices = feedbackLessons(run.choreId);
  if (
    !choices.includes(phrases.separate) &&
    !choices.includes(phrases.group) &&
    lessons.some(
      (l) =>
        l.fromRunId === run.id &&
        l.text ===
          "Group independent fills on the same form before observing again.",
    )
  )
    messages.push(
      "I found repeated page reads and saved a lesson to group independent fields next time.",
    );
  if (choices.length)
    messages.push(
      "For future " +
        chores.get(run.choreId) +
        " I’ll follow your preferences. " +
        choices.join(" "),
    );
  return messages.join(" ");
}

function interpret(text: string): Preference | Rating | undefined {
  if (
    /^(?:helpful|good(?: job)?|great(?: job)?|that (?:worked|was helpful)|👍)$/.test(
      text,
    )
  )
    return "helpful";
  if (
    /^(?:unhelpful|not helpful|wrong|bad|that (?:was wrong|didn't work)|👎)$/.test(
      text,
    )
  )
    return "unhelpful";
  if (
    /^(?:(?:read|check|fill|review) (?:(?:the |each |all )?fields? (?:one (?:by one|at a time)|separately|individually)|one field at a time)|(?:don't|do not|stop) (?:group|batch)(?:ing)? (?:safe )?(?:fills|fields))$/.test(
      text,
    )
  )
    return "separate";
  if (
    /^(?:group|batch) (?:the )?(?:safe |independent )?(?:fills|fields)(?: together)?$/.test(
      text,
    )
  )
    return "group";
  if (
    /^(?:(?:keep|make) (?:your |my |the )?(?:updates|replies|messages) (?:shorter|short|brief)|(?:shorter|fewer|brief|short) updates|be (?:brief|more concise)|too (?:verbose|many updates))$/.test(
      text,
    )
  )
    return "short";
  if (
    /^(?:(?:give|send|include|show)(?: me)? )?(?:more (?:detail|details|detailed updates)|detailed updates)$/.test(
      text,
    )
  )
    return "detailed";
}

export async function handleFeedback(
  text: string,
): Promise<string | undefined> {
  const msg = text
    .trim()
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "");
  const question =
    /^(?:how (?:did|have) you (?:improve|improved)|what (?:did|have) you learn(?:ed)?)$/.test(
      msg,
    );
  const prefix = /^(?:feedback|correction|change behavior)\b\s*:?\s*/;
  const explicit = prefix.test(msg);
  const body = msg
    .replace(prefix, "")
    .replace(/^(?:next time,? |please |from now on,? ){1,2}/, "")
    .replace(/,? (?:next time|please)$/, "");
  const choice = interpret(body);
  const rating = choice === "helpful" || choice === "unhelpful";
  if (!explicit && !question && (!choice || rating)) return;
  if (!question && !choice)
    return "I didn’t change anything. Try “feedback: helpful”, “feedback: not helpful”, “group safe fills”, “read fields one by one”, “short updates” or “more detail”. Approval rules stay in place.";
  const db = read();
  const run = db.runs.findLast(closed);
  if (!run)
    return "I need a finished request before I can review it or record feedback.";
  if (!choice) return progress(run, db);
  const metrics: Metrics = rating
    ? { helpful: choice === "helpful" }
    : { preference: choice };
  try {
    if (!rating) {
      const topic =
        choice === "separate" || choice === "group" ? "fields" : "updates";
      save(run.choreId + "-" + topic + ".json", {
        runId: run.id,
        at: now(),
        choice,
      });
    }
    // report writes locally before its first await. Let a slow upload finish
    // independently of the Photon webhook reply on this long-lived host.
    await Promise.race([
      report(run.id + "." + randomUUID() + ".rating.json", run, metrics, true),
      delay(1500, undefined, { ref: false }),
    ]);
  } catch {
    return "I couldn’t confirm that your feedback was saved. Please try again.";
  }
  const scope = chores.get(run.choreId);
  return rating
    ? `I recorded your rating for the last request (${scope}).`
    : `Saved for future ${scope}. ${phrases[choice]} I’ll still ask before submitting.`;
}
