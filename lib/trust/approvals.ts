// Human-in-the-loop approvals. The agent blocks here until someone approves from the web UI,
// a Photon message ("yes <id>"), or the terminal. Hard spend limits run first.
import { config } from "../config";
import { read, update, id, now, type Approval } from "../store";
import { checkSpend } from "./policy";
import { notify } from "../adapters/notify";

export type ApprovalInput = { runId: string; action: string; payee: string; amountUsd: number; reason: string };

export function spentTodayUsd(): number {
  const today = new Date().toISOString().slice(0, 10);
  return read()
    .approvals.filter((a) => a.status === "approved" && a.used && a.createdAt.startsWith(today))
    .reduce((sum, a) => sum + a.amountUsd, 0);
}

export function decide(approvalId: string, approve: boolean, by: string): Approval | undefined {
  return update((db) => {
    const a = db.approvals.find((x) => x.id === approvalId || x.id.endsWith(approvalId));
    if (!a || a.status !== "pending") return a;
    a.status = approve ? "approved" : "denied";
    a.decidedBy = by;
    a.decidedAt = now();
    return a;
  });
}

/** Returns the approved, unused approval for this run (if any) and marks it used. One approval = one commit click. */
export function consumeApproval(runId: string): Approval | undefined {
  return update((db) => {
    const a = db.approvals.find((x) => x.runId === runId && x.status === "approved" && !x.used);
    if (a) a.used = true;
    return a;
  });
}

export async function requestApproval(input: ApprovalInput, opts: { waitMs?: number; pollMs?: number } = {}): Promise<Approval> {
  const limit = checkSpend(input, spentTodayUsd(), config.trust);
  const approval: Approval = { id: id("apr"), ...input, status: "pending", createdAt: now() };
  if (!limit.ok) {
    approval.status = "denied";
    approval.decidedBy = `policy: ${limit.reason}`;
    approval.decidedAt = now();
  }
  update((db) => void db.approvals.push(approval));
  if (approval.status === "denied") return approval;

  const run = read().runs.find(r=>r.id===input.runId);
  const short = approval.id.slice(-6);
  const ask = input.amountUsd===0 ? "File the duplicate dispute with "+input.payee+"? No payment." :
    "Pay $"+input.amountUsd.toFixed(2)+" to "+input.payee+(run?.choreId==="pay-therapy-bill"?" on the card ending in 4242? Autopay stays off.":"?");
  await notify(ask+" Reply yes or no. Watch live "+(run?.viewerUrl||config.appUrl));

  const deadline = Date.now() + (opts.waitMs ?? config.trust.approvalTimeoutSec * 1000);
  while (Date.now() < deadline) {
    const a = read().approvals.find((x) => x.id === approval.id)!;
    if (a.status !== "pending") return a;
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 1000));
  }
  return update((db) => {
    const a = db.approvals.find((x) => x.id === approval.id)!;
    if (a.status === "pending") Object.assign(a, { status: "expired", decidedAt: now() });
    return a;
  });
}
