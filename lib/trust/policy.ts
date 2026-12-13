// Spend limits and "is this a commit button?" rules. Pure functions, unit tested in tests/policy.test.ts.

export type Limits = { maxPerPaymentUsd: number; maxDailyUsd: number; allowedPayees: string[] };
export type PaymentRequest = { payee: string; amountUsd: number };
export type Decision = { ok: true } | { ok: false; reason: string };

/** Labels that commit money or irreversible account changes. Clicking one needs an approved request. */
const SENSITIVE = /\b(pay|payment|send|submit|confirm|place order|purchase|buy|checkout|transfer|authori[sz]e|cancel|unsubscribe|terminate|dispute|delete|close account)\b/i;

/** Menu/nav labels that contain those words but only open a page. Extend for your target site. */
const NAVIGATION = /^(bill ?pay|pay bills|payments?|payment history|billing|transfer funds|transfers|disputes|subscriptions?)$/i;

export function isSensitiveLabel(label: string): boolean {
  const l = label.trim();
  return SENSITIVE.test(l) && !NAVIGATION.test(l);
}

/** Hard limits, checked before a human is even asked. Over-limit requests are denied outright. */
export function checkSpend(req: PaymentRequest, spentTodayUsd: number, limits: Limits): Decision {
  if (![limits.maxDailyUsd,limits.maxPerPaymentUsd,spentTodayUsd].every(v=>Number.isFinite(v)&&v>=0)) return {ok:false,reason:"Invalid spending limit."};
  if (Math.abs(Math.round(req.amountUsd*100)-req.amountUsd*100)>1e-7) return {ok:false,reason:"Invalid fractional cents."};
  if (!Number.isFinite(req.amountUsd) || req.amountUsd < 0) return { ok: false, reason: "Amount must be a non-negative number." };
  if (req.amountUsd > limits.maxPerPaymentUsd)
    return { ok: false, reason: `$${req.amountUsd} is over the per-payment limit of $${limits.maxPerPaymentUsd}.` };
  if (spentTodayUsd + req.amountUsd > limits.maxDailyUsd)
    return { ok: false, reason: `Would bring today's total to $${spentTodayUsd + req.amountUsd}, over the daily limit of $${limits.maxDailyUsd}.` };
  if (limits.allowedPayees.length && !limits.allowedPayees.some((p) => p.toLowerCase() === req.payee.trim().toLowerCase()))
    return { ok: false, reason: `Payee "${req.payee}" is not on the allowlist.` };
  return { ok: true };
}

/** Does the page (visible text + form values) really show this payee and amount? Returns a reason if not. */
export function pageMismatch(pageText: string, payee: string, amountUsd: number): string | undefined {
  const text = pageText.toLowerCase().replace(/,/g, "");
  const amounts = [amountUsd.toFixed(2), String(amountUsd)];
  if (!amounts.some((a) => new RegExp('(?:^|[^0-9.])'+a.replace('.', '[.]')+'(?:$|[^0-9.])').test(text))) return `The amount ${amountUsd.toFixed(2)} is not on the page.`;
  if (!text.includes(payee.trim().toLowerCase())) return `The payee "${payee}" is not on the page.`;
  return undefined;
}
