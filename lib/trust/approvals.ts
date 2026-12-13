// Single-use decisions. The same ledger lock covers the final budget check and reservation.
import { config } from "../config";
import { clinic, directory, dispute, pay } from "../accounts";
import { read, update, id, now, type Approval, type DB } from "../store";
import { checkSpend, type PaymentRequest } from "./policy";
import { notify } from "../adapters/notify";

export type ApprovalInput = {
  runId: string;
  action: string;
  payee: string;
  amountUsd: number;
  reason: string;
};
const pacific = (at: string) =>
  new Date(at).toLocaleDateString("en-CA", { timeZone: "America/Los_Angeles" });
export function spentTodayUsd(db = read(), userId = "me"): number {
  const today = pacific(now());
  return (
    db.approvals
      .filter(
        (a) =>
          a.status === "approved" &&
          a.used &&
          pacific(a.usedAt || a.createdAt) === today &&
          (db.runs.find((r) => r.id === a.runId)?.userId ?? "me") === userId,
      )
      .reduce((sum, a) => sum + Math.round(a.amountUsd * 100), 0) / 100
  );
}

function denial(db: DB, request: ApprovalInput) {
  const run = db.runs.find((r) => r.id === request.runId);
  const result = checkSpend(
    request,
    spentTodayUsd(db, run?.userId),
    config.trust,
  );
  if (!result.ok) return result.reason;
  if (!run) return "Unknown run.";
  if (run.status === "failed" || run.status === "succeeded")
    return "This run is closed.";
  const kind = run.choreId === "pay-electric-bill" ? "electric" : "therapy";
  const fact = db.families[run.userId]?.facts[kind];
  const saved = directory().find((a) => a.id === kind);
  if (
    !saved ||
    fact?.payee !== saved.name ||
    fact.portal !== saved.url ||
    request.payee !== saved.name
  )
    return "That payee is not on your saved account.";
  const expected =
    run.choreId === pay
      ? 45
      : run.choreId === dispute
        ? 0
        : kind === "electric"
          ? 42.5
          : undefined;
  if (request.amountUsd !== expected)
    return "The total changed. Please start a new request.";
  if (
    request.payee === clinic &&
    run.choreId === pay &&
    db.families[run.userId].facts.copay?.amountUsd !== 45
  )
    return "Your statement changed. Please start a new request.";
}
function expire(a: Approval) {
  if (!a.used && Date.now() >= Date.parse(a.expiresAt))
    Object.assign(a, { status: "expired", decidedAt: now() });
}
export function decide(
  approvalId: string,
  approve: boolean,
  by: string,
  sentAt?: string,
) {
  return update((db) => {
    if (
      !/^(apr_[a-f0-9]{12}|[a-f0-9]{6})$/.test(approvalId) ||
      !["web", "photon", "terminal", "eval", "test"].includes(by)
    )
      return;
    const matches = db.approvals.filter(
      (a) => a.status === "pending" && a.id.endsWith(approvalId),
    );
    if (matches.length !== 1) return;
    const a = matches[0];
    if (
      !db.runs.some((r) => r.id === a.runId && r.status === "waiting_approval")
    )
      return;
    if (
      by === "photon" &&
      (!sentAt || !(Date.parse(sentAt) >= Date.parse(a.createdAt)))
    )
      return;
    expire(a);
    if (a.status === "pending")
      Object.assign(a, {
        status: approve ? "approved" : "denied",
        decidedBy: by,
        decidedAt: now(),
      });
    return a;
  });
}

export function consumeApproval(
  runId: string,
  actual: PaymentRequest,
  approvalId?: string,
) {
  return update((db) => {
    const a = db.approvals.find(
      (x) =>
        x.runId === runId &&
        x.status === "approved" &&
        !x.used &&
        (!approvalId || x.id === approvalId),
    );
    if (!a) return;
    expire(a);
    if (a.status !== "approved") return;
    const why =
      a.payee !== actual.payee || a.amountUsd !== actual.amountUsd
        ? "The payment details changed."
        : denial(db, a);
    if (why) {
      Object.assign(a, { status: "denied", decidedBy: "policy: " + why });
      return;
    }
    a.used = true;
    a.usedAt = now();
    return a;
  });
}

export async function requestApproval(
  input: ApprovalInput,
  opts: { waitMs?: number; pollMs?: number; onAsk?: () => Promise<void> } = {},
): Promise<Approval> {
  const deadline =
    Date.now() + (opts.waitMs ?? config.trust.approvalTimeoutSec * 1000);
  const approval: Approval = {
    ...input,
    id: id("apr"),
    status: "pending",
    createdAt: now(),
    expiresAt: new Date(deadline).toISOString(),
  };
  const run = update((db) => {
    const why = denial(db, input);
    if (why)
      Object.assign(approval, {
        status: "denied",
        decidedAt: now(),
        decidedBy: "policy: " + why,
      });
    db.approvals.push(approval);
    const item = db.runs.find((r) => r.id === input.runId);
    if (!why && item) item.status = "waiting_approval";
    return item;
  });
  if (approval.status === "denied") return approval;
  await opts.onAsk?.();
  const ask =
    input.amountUsd === 0
      ? "File the duplicate dispute with " + input.payee + "? No payment."
      : "Pay $" +
        input.amountUsd.toFixed(2) +
        " to " +
        input.payee +
        (run?.choreId === pay
          ? " on the card ending in 4242? Autopay stays off."
          : "?");
  await notify(
    ask + " Reply yes or no. Watch live " + (run?.viewerUrl || config.appUrl),
  );
  while (Date.now() < deadline) {
    const a = read().approvals.find((x) => x.id === approval.id)!;
    if (a.status !== "pending") return a;
    await new Promise((r) =>
      setTimeout(
        r,
        Math.min(opts.pollMs ?? 250, Math.max(1, deadline - Date.now())),
      ),
    );
  }
  return update((db) => {
    const a = db.approvals.find((x) => x.id === approval.id)!;
    expire(a);
    return a;
  });
}
