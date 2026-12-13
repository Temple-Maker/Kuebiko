import { isCare } from "../care/types";
import { careHash, approvalText, checkRequest } from "../care/workflow";
// Single-use decisions. The same ledger lock covers the final budget check and reservation.
import { config } from "../config";
import { clinic, directory, dispute, pay } from "../accounts";
import {
  read,
  update,
  id,
  now,
  ledgerTime,
  type Approval,
  type Run,
  type DB,
} from "../store";
import { checkSpend, type PaymentRequest } from "./policy";
import { notify } from "../adapters/notify";

export type ApprovalInput = {
  runId: string;
  action: string;
  payee: string;
  amountUsd: number;
  reason: string;
  careHash?: string;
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
  if (run.cancelRequested) return "I stopped at your request.";
  if (isCare(run.choreId)) {
    if (
      !run.care ||
      request.action !== run.care.kind ||
      request.amountUsd !== 0 ||
      request.careHash !== careHash(run.care)
    )
      return "The clinic request changed. Please check it again.";
    return checkRequest(db, run.userId, run.choreId, run.care);
  }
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
  if (!a.used && ledgerTime() >= Date.parse(a.expiresAt))
    Object.assign(a, { status: "expired", decidedAt: now() });
}
export function currentPhonePrompt(db: DB, parent: string, sentAt?: string) {
  const row = db.messages.findLast(m => m.channel === "photon" && m.direction === "out");
  if (typeof parent !== "string" || !parent.trim() || !row ||
      row.providerId !== parent || row.failed || row.mocked !== false ||
      !(Date.parse(row.at) <= Date.parse(sentAt ?? "")) ||
      db.messages.some(m => m !== row && m.providerId === parent)) return;
  return row;
}
export function decide(
  approvalId: string,
  approve: boolean,
  by: string,
  sentAt?: string,
  photonReplyId?: string,
  parentMessageId?: string,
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
    if (by === "photon" && parentMessageId !== undefined) {
      // Recheck under the same lock as the decision. The newest outbound
      // message might be a reminder or a reply about a different request.
      const parent = currentPhonePrompt(db, parentMessageId, sentAt);
      const run = db.runs.find(r => r.id === a.runId);
      if (!run || run.endedAt || run.cancelRequested || !parent ||
          parent.notification?.purpose !== "approval" ||
          parent.notification.runId !== a.runId ||
          !(Date.parse(parent.at) >= Date.parse(a.createdAt)) ||
          parent.text !== approvalPrompt(a, run)) return;
    }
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
        photonReplyId: by === "photon" ? photonReplyId : undefined,
        decidedAt: now(),
      });
    return a;
  });
}

export function consumeApproval(
  runId: string,
  actual: PaymentRequest & { careHash?: string },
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
      a.payee !== actual.payee ||
      a.amountUsd !== actual.amountUsd ||
      a.careHash !== actual.careHash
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

export function approvalPrompt(input: ApprovalInput & {allowLike?: boolean}, run: Run | undefined) {
  const ask = run?.care
    ? approvalText(run.care)
    : input.amountUsd === 0
      ? "File the duplicate dispute with " + input.payee + "? No payment."
      : "Pay $" +
        input.amountUsd.toFixed(2) +
        " to " +
        input.payee +
        (run?.choreId === pay
          ? " on the card ending in 4242? Autopay stays off."
          : "?");
  return (
    ask + (input.allowLike && input.amountUsd === 0
      ? " 👍 to approve. Watch live "
      : " Reply yes or no. Watch live ") + (run?.viewerUrl || config.appUrl)
  );
}

export async function requestApproval(
  input: ApprovalInput,
  opts: { waitMs?: number; pollMs?: number; onAsk?: () => Promise<void> } = {},
): Promise<Approval> {
  const created = ledgerTime();
  const duration = opts.waitMs ?? config.trust.approvalTimeoutSec * 1000;
  const deadline = created + duration;
  const waitUntil = performance.now() + duration;
  const approval: Approval = {
    ...input,
    ...(process.env.KUEBIKO_RICH_MESSAGES === "1" && input.amountUsd === 0 ? {allowLike:true} : {}),
    id: id("apr"),
    status: "pending",
    createdAt: new Date(created).toISOString(),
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
  await notify(approvalPrompt(approval, run), {
    runId: input.runId,
    purpose: "approval",
  });
  while (performance.now() < waitUntil) {
    const a = read().approvals.find((x) => x.id === approval.id)!;
    if (a.status !== "pending") return a;
    await new Promise((r) =>
      setTimeout(
        r,
        Math.min(
          opts.pollMs ?? 250,
          Math.max(1, waitUntil - performance.now()),
        ),
      ),
    );
  }
  return update((db) => {
    const a = db.approvals.find((x) => x.id === approval.id)!;
    expire(a);
    return a;
  });
}
