import { describe, expect, it } from "vitest";
import { checkSpend, isSensitiveLabel, pageMismatch } from "@/lib/trust/policy";

const limits = { maxPerPaymentUsd: 100, maxDailyUsd: 150, allowedPayees: [] as string[] };

describe("spend limits", () => {
  it("allows a payment under both limits", () => expect(checkSpend({ payee: "A", amountUsd: 42.5 }, 0, limits)).toEqual({ ok: true }));
  it("blocks over the per-payment limit", () => expect(checkSpend({ payee: "A", amountUsd: 100.01 }, 0, limits).ok).toBe(false));
  it("blocks over the daily limit", () => expect(checkSpend({ payee: "A", amountUsd: 60 }, 100, limits).ok).toBe(false));
  it("rejects negative and NaN amounts", () => {
    expect(checkSpend({ payee: "A", amountUsd: -1 }, 0, limits).ok).toBe(false);
    expect(checkSpend({ payee: "A", amountUsd: NaN }, 0, limits).ok).toBe(false);
  });
  it("enforces the payee allowlist, case-insensitively", () => {
    const l = { ...limits, allowedPayees: ["Bay Power & Light"] };
    expect(checkSpend({ payee: "bay power & light", amountUsd: 1 }, 0, l).ok).toBe(true);
    expect(checkSpend({ payee: "Scam LLC", amountUsd: 1 }, 0, l).ok).toBe(false);
  });
});

describe("sensitive buttons", () => {
  it.each(["Send Payment", "Pay now", "Confirm", "Cancel membership", "Submit dispute", "Place order"])("%s needs approval", (l) =>
    expect(isSensitiveLabel(l)).toBe(true));
  it.each(["Bill Pay", "Transfer Funds", "Payments", "Accounts Overview", "Payee Name", "Next", "Search"])("%s does not", (l) => expect(isSensitiveLabel(l)).toBe(false));
});

describe("page cross-check", () => {
  const page = "Bill Payment Service\nBay Power & Light\n556677\n42.50";
  it("passes when payee and amount are on the page", () => expect(pageMismatch(page, "Bay Power & Light", 42.5)).toBeUndefined());
  it("catches a different amount", () => expect(pageMismatch(page, "Bay Power & Light", 425)).toMatch(/amount/));
  it("catches a different payee", () => expect(pageMismatch(page, "Scam LLC", 42.5)).toMatch(/payee/));
  it("ignores thousands separators", () => expect(pageMismatch("Rent 2,450.00 BayRent", "BayRent", 2450)).toBeUndefined());
});
