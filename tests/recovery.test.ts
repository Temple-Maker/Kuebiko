import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { clinic, dispute, pay } from "@/lib/accounts";
import { recoverExpiredRuns } from "@/lib/care/recovery";
import { booking, form } from "@/lib/care/types";
import { config } from "@/lib/config";
import { handleInboundText } from "@/lib/inbound";
import { startRunInBackground } from "@/lib/runner";
import * as store from "@/lib/store";
import type { Approval, Run } from "@/lib/store";
import { spentTodayUsd } from "@/lib/trust/approvals";

vi.mock("@/lib/runner", () => ({ startRunInBackground: vi.fn() }));

const limit = 25 * 60_000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const run = (id: string, choreId: string, fields: Partial<Run> = {}): Run => ({
  id,
  choreId,
  userId: "me",
  status: "running",
  startedAt: ago(limit),
  steps: [],
  ticket: "test-ticket-" + id,
  ...fields,
});
const approval = (runId: string, fields: Partial<Approval> = {}): Approval => ({
  id: store.id("apr"),
  runId,
  action: "payment",
  payee: clinic,
  amountUsd: 45,
  reason: "Test copay",
  status: "pending",
  createdAt: ago(60_000),
  expiresAt: ago(-60_000),
  ...fields,
});

beforeEach(() => {
  const original = config.dataDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-recovery-"));
  config.dataDir = dir;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T20:00:00Z"));
  return () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    config.dataDir = original;
    fs.rmSync(dir, { recursive: true, force: true });
  };
});

it("does not create or rewrite a ledger when nothing qualifies", () => {
  expect(recoverExpiredRuns()).toBe(0);
  expect(fs.readdirSync(config.dataDir)).toEqual([]);
  store.update((db) => {
    db.runs.push(
      run("young", pay, { startedAt: ago(limit - 1) }),
      run("unknown", booking, { startedAt: "invalid" }),
      run("future", form, { startedAt: ago(-1) }),
      run("closed", dispute, { status: "failed", endedAt: ago(1) }),
      run("utility", "pay-electric-bill"),
      run("other", "some-other-chore"),
      run("family", booking, { userId: "somebody-else" }),
    );
    db.approvals.push(...db.runs.map((r) => approval(r.id)));
  });
  const before = store.read();
  const rename = vi.spyOn(fs, "renameSync");
  expect(recoverExpiredRuns()).toBe(0);
  expect(rename).not.toHaveBeenCalled();
  expect(store.read()).toEqual(before);
});

it("closes only abandoned Bright Steps runs at the minute boundary, once", () => {
  const unrelated = run("other", "pay-electric-bill");
  const unrelatedApproval = approval(unrelated.id);
  store.update((db) => {
    db.runs.push(
      run("payment", pay, { status: "waiting_approval" }),
      run("dispute", dispute, { startedAt: ago(limit + 1) }),
      run("visit", booking),
      run("intake", form),
      unrelated,
    );
    db.approvals.push(approval("payment"), unrelatedApproval);
  });
  const rename = vi.spyOn(fs, "renameSync");
  expect(recoverExpiredRuns()).toBe(4);
  const db = store.read();
  for (const r of db.runs.slice(0, 4)) {
    expect(r).toMatchObject({
      status: "failed",
      cancelRequested: true,
      endedAt: store.now(),
    });
    expect(r.ticket).toBeUndefined();
    expect(r.error).toMatch(/timed out before submission/);
    expect(r.steps).toEqual([
      {
        tool: "stopped",
        at: store.now(),
        input: null,
        output: r.error,
        blocked: true,
      },
    ]);
  }
  expect(db.runs.at(-1)).toEqual(unrelated);
  expect(db.approvals[0].status).toBe("expired");
  expect(db.approvals[1]).toEqual(unrelatedApproval);
  expect(db.messages).toEqual([]);
  expect(recoverExpiredRuns()).toBe(0);
  expect(store.read()).toEqual(db);
  expect(rename).toHaveBeenCalledTimes(1);
});

it("keeps spent approvals and prior denials intact and warns about unverified submissions", () => {
  const used = approval("payment", {
    status: "approved",
    used: true,
    usedAt: ago(500),
  });
  const denied = approval("payment", { status: "denied", decidedBy: "web" });
  const expired = approval("payment", { status: "expired" });
  const unused = approval("payment", {
    status: "approved",
    decidedBy: "web",
    decidedAt: ago(1000),
  });
  store.update((db) => {
    db.runs.push(run("payment", pay));
    db.approvals.push(used, denied, expired, unused);
  });
  expect(spentTodayUsd()).toBe(45);
  recoverExpiredRuns();
  const db = store.read();
  expect(spentTodayUsd(db)).toBe(45);
  expect(db.approvals).toEqual([
    used,
    denied,
    expired,
    { ...unused, status: "expired" },
  ]);
  expect(db.runs[0].error).toMatch(/approval was used.*Check the portal/);
  expect(db.runs[0].receipt).toBeUndefined();
});

it("reports recorded references without changing either kind of receipt", () => {
  const receipt = {
    ref: "PAY-TEST",
    invoice: "BS-104",
    amount: 45,
    autopay: false,
    at: ago(500),
  };
  const careReceipt = {
    ref: "APT-TEST",
    kind: "book" as const,
    at: ago(500),
    slot: { id: "test", label: "Test appointment", start: ago(-86400000) },
  };
  store.update((db) => {
    db.runs.push(
      run("payment", pay, { receipt }),
      run("visit", booking, { careReceipt }),
    );
    db.approvals.push(
      approval("payment", {
        status: "approved",
        used: true,
        usedAt: ago(1000),
      }),
    );
  });
  expect(recoverExpiredRuns()).toBe(2);
  const [payment, visit] = store.read().runs;
  expect(payment.receipt).toEqual(receipt);
  expect(visit.careReceipt).toEqual(careReceipt);
  expect(payment.error).toContain(receipt.ref);
  expect(visit.error).toContain(careReceipt.ref);
});

it("releases a missing end marker without replacing a final status or explanation", () => {
  store.update((db) =>
    db.runs.push(
      run("done", booking, {
        status: "succeeded",
        summary: "Already confirmed.",
      }),
      run("failed", form, {
        status: "failed",
        error: "I stopped at your request.",
      }),
    ),
  );
  expect(recoverExpiredRuns()).toBe(2);
  const [done, failed] = store.read().runs;
  expect(done).toMatchObject({
    status: "succeeded",
    summary: "Already confirmed.",
    endedAt: store.now(),
    steps: [],
  });
  expect(done.error).toBeUndefined();
  expect(failed).toMatchObject({
    status: "failed",
    error: "I stopped at your request.",
    endedAt: store.now(),
    steps: [],
  });
});

it("rechecks the locked state if a worker finished after the initial read", () => {
  store.update((db) => db.runs.push(run("concurrent", form)));
  const earlier = store.read();
  store.update((db) => {
    Object.assign(db.runs[0], {
      status: "succeeded",
      endedAt: store.now(),
      summary: "Completed.",
    });
  });
  const finished = store.read();
  vi.spyOn(store, "read").mockReturnValueOnce(earlier);
  expect(recoverExpiredRuns()).toBe(0);
  expect(store.read()).toEqual(finished);
});

it("expires an open approval before processing a late yes and explains the stop", async () => {
  const pending = approval("payment");
  store.update((db) => {
    db.runs.push(
      run("payment", pay, {
        status: "waiting_approval",
        startedAt: ago(limit - 1),
      }),
    );
    db.approvals.push(pending);
  });
  expect(recoverExpiredRuns()).toBe(0);
  vi.advanceTimersByTime(1);
  await handleInboundText("yes", "web", { approvalId: pending.id });
  const db = store.read();
  expect(db.approvals[0].status).toBe("expired");
  expect(db.approvals[0].used).toBeUndefined();
  expect(db.runs[0].receipt).toBeUndefined();
  expect(await handleInboundText("status", "web")).toContain("timed out");
  expect(await handleInboundText("What did you do?", "web")).toContain(
    "timed out",
  );
  expect(await handleInboundText("start new demo", "web")).toContain(
    "fresh statement",
  );
  expect(startRunInBackground).not.toHaveBeenCalled();
  expect(store.read().messages).toEqual([]);
});
