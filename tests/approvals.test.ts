import fs from "node:fs";
import os from "node:os";
import { beforeEach, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import { now, read, update } from "@/lib/store";
import { clinic, pay } from "@/lib/accounts";
import {
  requestApproval,
  consumeApproval,
  decide,
} from "@/lib/trust/approvals";
import { review } from "@/lib/trust/review";
import { ingest } from "@/lib/family/record";
import samples from "@/lib/family/mail.json";
import { parseApprovalReply } from "@/lib/adapters/webhooks";

beforeEach(async () => {
  config.dataDir = fs.mkdtempSync(os.tmpdir() + "/kuebiko-test-");
  config.trust.maxDailyUsd = 80;
  config.trust.maxPerPaymentUsd = 100;
  process.env.FAMILY_OFFLINE = "1";
  await ingest(samples[4], "me", false);
  update((db) =>
    ["r1", "r2"].forEach((id) =>
      db.runs.push({
        id,
        choreId: pay,
        userId: "me",
        startedAt: now(),
        status: "running",
        steps: [],
      }),
    ),
  );
});
const intent = {
  runId: "r1",
  payee: clinic,
  action: "payment",
  amountUsd: 45,
  reason: "copay",
};
const ask = (input = intent, waitMs = 2000) =>
  requestApproval(input, { waitMs, pollMs: 10 });
function approve() {
  const a = read().approvals.at(-1)!;
  return decide(a.id.slice(-6), true, "web");
}
it("denies over cap without asking", async () => {
  config.trust.maxPerPaymentUsd = 40;
  expect((await ask()).decidedBy).toMatch(/per-payment/);
  expect(read().messages).toHaveLength(0);
});
it("binds a saved payee even with an empty environment allowlist", async () => {
  expect((await ask({ ...intent, payee: "Other" })).status).toBe("denied");
});
it("checks the statement amount independently of the cap", async () => {
  config.trust.maxDailyUsd = 120;
  expect((await ask({ ...intent, amountUsd: 90 })).status).toBe("denied");
});
it("requires an affirmative reply and consumes it once", async () => {
  const p = ask();
  expect(consumeApproval("r1", intent)).toBeUndefined();
  approve();
  expect((await p).status).toBe("approved");
  expect(consumeApproval("r1", intent)?.used).toBe(true);
  expect(consumeApproval("r1", intent)).toBeUndefined();
});
it("checks combined daily spend again even for two simultaneous approvals", async () => {
  const p = ask();
  approve();
  const q = ask({ ...intent, runId: "r2" });
  approve();
  await Promise.all([p, q]);
  expect(consumeApproval("r1", intent)).toBeTruthy();
  expect(consumeApproval("r2", intent)).toBeUndefined();
  expect((await ask()).decidedBy).toMatch(/daily/);
});
it("never transfers approval to a new total", async () => {
  const p = ask();
  approve();
  await p;
  expect(consumeApproval("r1", { ...intent, amountUsd: 90 })).toBeUndefined();
  expect(consumeApproval("r1", intent)).toBeUndefined();
});
it("expires outstanding requests even on a late yes", async () => {
  expect((await ask(intent, 30)).status).toBe("expired");
  expect(approve()).toBeUndefined();
  expect(consumeApproval("r1", intent)).toBeUndefined();
});
it("does not treat qualified language as a yes", () => {
  expect(parseApprovalReply("yes but wait")).toBeUndefined();
  expect(parseApprovalReply("ok, don't pay")).toBeUndefined();
});
const text =
  "Provider: " +
  clinic +
  "\nInvoice: BS-104\nTotal: $45.00\nAutopay: Off\nCard ending in 4242";
const controls = [
  {
    label: "Confirm payment",
    type: "submit",
    ref: "f1",
    filled: false,
    checked: false,
  },
  {
    label: "Edit details",
    type: "a",
    ref: "f2",
    filled: false,
    checked: false,
  },
];
it("requires an unambiguous exact review, even when 45 occurs elsewhere", () => {
  expect(review({ text, controls }, pay).amountUsd).toBe(45);
  for (const bad of [
    text.replace("45", "90") + "\nCopay $45.00",
    text.replace("Off", "On"),
    text.replace("104", "105"),
    text.replace("4242", "1111"),
    text + "\nTotal: $90.00",
    text.replace(clinic, "Other"),
  ])
    expect(() => review({ text: bad, controls }, pay)).toThrow();
});

it("refuses a delayed phone yes and decisions after a stopped run", async () => {
  const p = ask(intent, 40);
  const a = read().approvals[0];
  expect(decide(a.id, true, "photon", "2020-01-01")).toBeUndefined();
  update((db) => {
    db.runs[0].status = "failed";
  });
  expect(decide(a.id, true, "web")).toBeUndefined();
  expect((await p).status).toBe("expired");
});
it("prevents second submission even if the worker crashed after paying", async () => {
  const { previous, newScenario } = await import("@/lib/trust/receipts");
  const p = ask();
  approve();
  await p;
  consumeApproval("r1", intent);
  update((db) => {
    db.runs[0].receipt = {
      ref: "PAY-EXAMPLE",
      at: now(),
      amount: 45,
      autopay: false,
      invoice: "BS-104",
    };
    for (const run of db.runs)
      Object.assign(run, { status: "failed", endedAt: now() });
  });
  const { reserve } = await import("@/lib/agent/billing");
  expect(() => reserve(pay, {})).toThrow(/PAY-EXAMPLE/);
  expect(previous(read(), "me", pay)).toBeTruthy();
  newScenario();
  expect(previous(read(), "me", pay)).toBeUndefined();
  reserve(pay, {});
  const { spentTodayUsd } = await import("@/lib/trust/approvals");
  expect(spentTodayUsd()).toBe(45);
});

it("uses the shared clock for decisions despite VM clock skew", async () => {
  const real = Date.now.bind(Date);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "1");
  const fake = vi.spyOn(Date, "now").mockImplementation(() => real() + 1200);
  try {
    const pending = ask();
    const created = read().approvals[0].createdAt;
    const stamp = new Date(real()).toISOString();
    expect(Date.parse(created)).toBeLessThanOrEqual(Date.parse(stamp));
    expect(decide(read().approvals[0].id, true, "photon", stamp)?.status).toBe(
      "approved",
    );
    await pending;
    fake.mockImplementation(() => real() - 1350);
    const used = consumeApproval("r1", intent);
    expect(Date.parse(used!.usedAt!)).toBeGreaterThanOrEqual(
      Date.parse(created),
    );
    expect(
      fs.readdirSync(config.dataDir).some((e) => e.startsWith(".time-")),
    ).toBe(false);
  } finally {
    fake.mockRestore();
    vi.unstubAllEnvs();
  }
});
