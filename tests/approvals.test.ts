import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Isolated store + mocked channels for each test.
beforeEach(() => {
  vi.resetModules();
  process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "hb-"));
  process.env.MAX_PER_PAYMENT_USD = "100";
  process.env.MAX_DAILY_USD = "120";
  process.env.PHOTON_MOCK = "1";
  process.env.PRIMITIVE_MOCK = "1";
});

const load = async () => ({ ...(await import("@/lib/trust/approvals")), ...(await import("@/lib/store")) });

describe("approvals", () => {
  it("denies over-limit requests without asking anyone", async () => {
    const { requestApproval } = await load();
    const a = await requestApproval({ runId: "r1", action: "bill payment", payee: "X", amountUsd: 500, reason: "" }, { waitMs: 50 });
    expect(a.status).toBe("denied");
    expect(a.decidedBy).toMatch(/per-payment limit/);
  });

  it("waits for a human, then the approval can be used exactly once", async () => {
    const { requestApproval, decide, consumeApproval, read } = await load();
    const pending = requestApproval({ runId: "r2", action: "bill payment", payee: "X", amountUsd: 40, reason: "" }, { waitMs: 5000, pollMs: 20 });
    await new Promise((r) => setTimeout(r, 100));
    const id = read().approvals[0].id;
    decide(id.slice(-6), true, "test");
    expect((await pending).status).toBe("approved");
    expect(consumeApproval("r2")?.id).toBe(id);
    expect(consumeApproval("r2")).toBeUndefined();
  });

  it("expires when nobody answers", async () => {
    const { requestApproval } = await load();
    const a = await requestApproval({ runId: "r3", action: "x", payee: "X", amountUsd: 1, reason: "" }, { waitMs: 60, pollMs: 20 });
    expect(a.status).toBe("expired");
  });

  it("counts used approvals against the daily limit", async () => {
    const { requestApproval, decide, consumeApproval, read } = await load();
    const p = requestApproval({ runId: "r4", action: "x", payee: "X", amountUsd: 90, reason: "" }, { waitMs: 5000, pollMs: 20 });
    await new Promise((r) => setTimeout(r, 100));
    decide(read().approvals[0].id, true, "test");
    await p;
    consumeApproval("r4");
    const second = await requestApproval({ runId: "r5", action: "x", payee: "X", amountUsd: 40, reason: "" }, { waitMs: 50 });
    expect(second.status).toBe("denied");
    expect(second.decidedBy).toMatch(/daily limit/);
  });
});
