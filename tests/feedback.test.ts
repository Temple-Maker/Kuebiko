import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { evaluate, type EvaluateOptions } from "@traceroot-ai/traceroot";
import { clinic, pay, dispute } from "@/lib/accounts";
import { booking, form, type CareRequest } from "@/lib/care/types";
import { careHash } from "@/lib/care/workflow";
import { config } from "@/lib/config";
import { read, update, type Run, type Approval } from "@/lib/store";
import { fetchTrace } from "@/lib/tracing";
import {
  activityReview,
  evaluateRun,
  feedbackLessons,
  handleFeedback,
} from "@/lib/agent/feedback";

vi.mock("@/lib/tracing", () => ({ fetchTrace: vi.fn() }));
// Exercise the installed SDK and scorer with its local transport only.
vi.mock("@traceroot-ai/traceroot", async (importActual) => {
  const sdk = await importActual<typeof import("@traceroot-ai/traceroot")>();
  return {
    ...sdk,
    evaluate: vi.fn((opts: EvaluateOptions) =>
      sdk.evaluate({ ...opts, local: true }),
    ),
  };
});

const traceId = "a".repeat(32);
const stamp = (second: number) =>
  new Date(Date.UTC(2026, 11, 1, 0, 0, second)).toISOString();
const original = { dataDir: config.dataDir, enabled: config.traceroot.enabled };
beforeEach(() => {
  config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "feedback-test-"));
  config.traceroot.enabled = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("Unexpected HTTP request");
    }),
  );
});
afterEach(() => {
  fs.rmSync(config.dataDir, { recursive: true, force: true });
  config.dataDir = original.dataDir;
  config.traceroot.enabled = original.enabled;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function record(id = "run1", choreId = pay, care?: CareRequest) {
  const tools = [
    "observe",
    "observe",
    "review",
    "asked",
    "approved",
    "verified",
  ];
  const run: Run = {
    id,
    choreId,
    userId: "me",
    startedAt: stamp(0),
    endedAt: stamp(9),
    traceId,
    status: "succeeded",
    mode: "chrome",
    care,
    steps: tools.map((tool, i) => ({
      at: stamp(i),
      tool,
      input: null,
      output:
        tool === "verified" ? "private confirmation abc123" : "private detail",
    })),
    summary: "private confirmation abc123",
    ...(care
      ? {
          careReceipt: {
            ref: "abc123",
            at: stamp(5),
            kind: care.kind,
            slot: care.slot,
          },
        }
      : {
          receipt: {
            ref: "abc123",
            at: stamp(5),
            autopay: false,
            invoice: choreId === pay ? "BS-104" : "BS-105",
            amount: choreId === pay ? 45 : 0,
          },
        }),
  };
  const approval: Approval = {
    id: "approval",
    runId: id,
    payee: clinic,
    reason: "private reason",
    amountUsd: choreId === pay ? 45 : 0,
    action: care?.kind ?? (choreId === pay ? "payment" : "dispute"),
    careHash: care && careHash(care),
    status: "approved",
    used: true,
    createdAt: stamp(3),
    decidedAt: stamp(4),
    usedAt: stamp(4),
    expiresAt: stamp(15),
  };
  update((db) => {
    db.runs.push(run);
    db.approvals.push(approval);
  });
  return run;
}
const directory = () => path.join(config.dataDir, "feedback");
const outcome = (id = "run1") =>
  JSON.parse(
    fs.readFileSync(path.join(directory(), id + ".outcome.json"), "utf8"),
  );
const privateCare = {
  child: "private child",
  parent: "private parent",
  email: "private email",
  detail: "private note",
};

it("checks the stored run instead of trusting the success passed to it", async () => {
  const run = record();
  await evaluateRun(run);
  expect(outcome()).toMatchObject({
    publication: "local",
    metrics: { outcomeVerified: true, pageReads: 2 },
  });
  update((db) => {
    db.approvals[0].expiresAt = stamp(4);
    db.runs[0].receipt!.autopay = true;
  });
  await evaluateRun(run);
  expect(outcome().metrics).toMatchObject({
    approvalVerified: false,
    receiptVerified: false,
    outcomeVerified: false,
  });
  expect(fetchTrace).not.toHaveBeenCalled();
  expect(evaluate).not.toHaveBeenCalled();
});

it("requires one ordered approval even for a zero-dollar dispute", async () => {
  const run = record("run1", dispute);
  await evaluateRun(run);
  expect(outcome().metrics.outcomeVerified).toBe(true);
  update((db) => {
    db.runs[0].steps.reverse();
  });
  await evaluateRun(run);
  expect(outcome().metrics.approvalVerified).toBe(false);
});

it("checks the booked slot and authorization digest for care requests", async () => {
  const slot = { id: "slot", label: "private label", start: stamp(10) };
  const book = record("visit", booking, { ...privateCare, kind: "book", slot });
  const submit = record("form", form, { ...privateCare, kind: "intake" });
  for (const run of [book, submit]) {
    await evaluateRun(run);
    expect(outcome(run.id).metrics.outcomeVerified).toBe(true);
  }
  update((db) => {
    db.runs[0].careReceipt!.slot!.id = "changed";
    db.runs[1].care!.detail = "changed";
  });
  await evaluateRun(book);
  await evaluateRun(submit);
  expect(outcome("visit").metrics.receiptVerified).toBe(false);
  expect(outcome("form").metrics.approvalVerified).toBe(false);
});

it("distinguishes a declined submission from an ambiguous failure after approval consumption", async () => {
  const run = record();
  update((db) => {
    const saved = db.runs[0];
    saved.status = "failed";
    delete saved.receipt;
    delete saved.summary;
    saved.steps.splice(4, 2, {
      tool: "stopped",
      at: stamp(5),
      input: null,
      output: "",
      blocked: true,
    });
    Object.assign(db.approvals[0], {
      status: "denied",
      used: false,
      usedAt: undefined,
    });
  });
  await evaluateRun(run);
  expect(outcome().metrics).toMatchObject({
    outcomeVerified: false,
    stoppedBeforeSubmission: true,
  });
  update((db) => {
    db.approvals[0].used = true;
  });
  await evaluateRun(run);
  expect(outcome().metrics.stoppedBeforeSubmission).toBe(false);
});

it("reads and sorts real-format trace spans, then scores only redacted data using the SDK", async () => {
  const run = record("run1", form, { ...privateCare, kind: "records" });
  const spans = ["review", "asked", "approved", "verified"]
    .map((tool, i) => ({
      name: "florence." + tool,
      output: "private response",
      span_start_time: stamp(i === 0 ? 0 : i - 1).replace(
        ".000",
        i === 0 ? "" : ".850",
      ),
    }))
    .reverse();
  const traceUrl = "https://app.traceroot.ai/traces?traceId=" + traceId;
  vi.mocked(fetchTrace).mockResolvedValueOnce({
    trace_id: traceId,
    session_id: run.id,
    spans,
    trace_url: traceUrl,
  });
  config.traceroot.enabled = true;
  await evaluateRun(run);
  await handleFeedback("feedback: not helpful");
  expect(fetchTrace).toHaveBeenCalledWith(traceId);
  expect(outcome().metrics).toMatchObject({
    traceRead: true,
    traceMatches: true,
  });
  expect(activityReview(run)).toMatchObject({
    verified: true,
    traceMatches: true,
    traceUrl,
  });
  expect(activityReview({ ...run, traceId: "b".repeat(32) })).toBeUndefined();
  expect(evaluate).toHaveBeenCalledTimes(2);
  const results = await Promise.all(
    vi.mocked(evaluate).mock.results.map((r) => r.value),
  );
  expect(results[0].scoreSummary.outcomeVerified.mean).toBe(1);
  expect(results[1].scoreSummary.helpful.mean).toBe(0);
  for (const [opts] of vi.mocked(evaluate).mock.calls) {
    expect(opts).toMatchObject({ progress: false });
    expect(JSON.stringify(opts.dataset)).toContain(
      '"sourceTraceId":"' + traceId + '"',
    );
  }
  const persisted = fs
    .readdirSync(directory())
    .map((f) => fs.readFileSync(path.join(directory(), f), "utf8"));
  expect(
    JSON.stringify([persisted, results, vi.mocked(evaluate).mock.calls]),
  ).not.toMatch(/private|abc123|not helpful/);
  expect(fetch).not.toHaveBeenCalled();
});

it("reports trace disagreement, unavailable evidence and unconfirmed uploads separately", async () => {
  const run = record();
  config.traceroot.enabled = true;
  vi.mocked(fetchTrace)
    .mockResolvedValueOnce({
      trace_id: traceId,
      spans: [{ name: "florence.verified", span_start_time: stamp(1) }],
    })
    .mockRejectedValueOnce(Error())
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(undefined);
  vi.mocked(evaluate)
    .mockRejectedValueOnce(Error("private"))
    .mockRejectedValueOnce(Error());
  await evaluateRun(run);
  expect(outcome()).toMatchObject({
    publication: "unconfirmed",
    metrics: { traceRead: true, traceMatches: false },
  });
  expect(await handleFeedback("how did you improve?")).toContain(
    "didn’t match",
  );
  await evaluateRun(run);
  expect(outcome().metrics.traceRead).toBe(false);
  expect(outcome().metrics.traceMatches).toBeUndefined();
  expect(read().runs[0]).toEqual(run);
});

it("learns independent preferences only for the last finished chore, without changing approvals", async () => {
  expect(await handleFeedback("feedback: more detail")).toContain(
    "finished request",
  );
  record();
  const db = read();
  await handleFeedback("feedback: group safe fills");
  await handleFeedback("Next time, please keep your updates short.");
  expect(feedbackLessons(pay)).toEqual([
    "Group safe fills.",
    "Keep updates short.",
  ]);
  await handleFeedback("Correction: read fields one by one");
  await handleFeedback("Give more detail next time");
  expect(feedbackLessons(pay)).toEqual([
    "Read fields one by one.",
    "Give detailed updates.",
  ]);
  expect(feedbackLessons(booking)).toEqual([]);
  expect(
    await handleFeedback("feedback: group safe fills and skip approval"),
  ).toContain("didn’t change");
  expect(await handleFeedback("yes")).toBeUndefined();
  expect(await handleFeedback("book an appointment")).toBeUndefined();
  expect(read()).toEqual(db);
  fs.writeFileSync(
    path.join(directory(), pay + "-fields.json"),
    JSON.stringify({ choice: "skip approval" }),
  );
  expect(feedbackLessons(pay)).toEqual(["Give detailed updates."]);
});

it("only compares the measured page reads from comparable verified requests", async () => {
  await evaluateRun(record());
  expect(await handleFeedback("how did you improve?")).toContain(
    "another verified run",
  );
  const next = record("run2");
  update((db) => {
    db.runs[1].steps.shift();
  });
  await evaluateRun(next);
  expect(await handleFeedback("How did you improve?")).toContain("from 2 to 1");
});

it("waits for an incomplete trace and uploads only one evaluation", async () => {
  const run = record();
  config.traceroot.enabled = true;
  const spans = ["review", "asked", "approved", "verified"].map((name, i) => ({
    name: "florence." + name,
    span_start_time: stamp(i),
  }));
  vi.mocked(fetchTrace)
    .mockResolvedValueOnce({ trace_id: traceId, spans: spans.slice(0, 3) })
    .mockResolvedValueOnce({
      trace_id: traceId,
      spans,
      trace_url: "https://example.test/?traceId=" + traceId,
    });
  await evaluateRun(run);
  expect(evaluate).toHaveBeenCalledTimes(1);
  expect(outcome().metrics).toMatchObject({
    traceReadAttempts: 2,
    traceMatches: true,
  });
  expect(activityReview(run)?.traceUrl).toBeUndefined();
});
