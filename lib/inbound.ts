import { newScenario } from "./trust/receipts";
import { recap } from "./agent/recap";
import { answer } from "./family/record";
import { read } from "./store";
import { lookupAccount, pay, dispute } from "./accounts";
import { decide } from "./trust/approvals";
import { parseApprovalReply } from "./adapters/webhooks";
import { startRunInBackground } from "./runner";

export async function handleInboundText(
  text: string,
  by: string,
  context: { sentAt?: string; approvalId?: string } = {},
): Promise<string> {
  if (/^start new demo$/i.test(text.trim())) return newScenario();
  const reply = parseApprovalReply(text);
  const db = read();
  if (reply) {
    const pending = db.approvals.filter(
      (a) =>
        a.status === "pending" &&
        db.runs.some(
          (r) => r.id === a.runId && r.status === "waiting_approval",
        ) &&
        (!context.approvalId || a.id === context.approvalId) &&
        (!reply.id || a.id.endsWith(reply.id)),
    );
    if (pending.length !== 1)
      return "There’s no single request waiting for that reply.";
    const a = decide(pending[0].id, reply.approve, by, context.sentAt);
    return a?.status === "approved"
      ? "Thanks. I’ll check the details once more."
      : "I won’t go ahead.";
  }
  const last = db.runs.at(-1);
  if (/^status\b/i.test(text))
    return (
      last?.summary ||
      last?.error ||
      (last ? "I’m still working on it." : "No runs yet.")
    );
  if (
    /what (did|have) you|why (did|have)|^why|^steps|run cost|cost.*run|how much.*(cost|spend)|what happened/i.test(
      text,
    )
  )
    return last ? recap(last, text) : "No steps yet.";
  if (/https?:|www\.|\b(don’t|don't|do not|never|stop|cancel)\b/i.test(text))
    return "I won’t start anything. Tell me the provider and what you need in your own words.";
  if (
    !/\b(pay|settle|cover|handle|take care of|dispute|contest|challenge|flag|report)\b/i.test(
      text,
    )
  ) {
    const info = answer(text);
    if (info) return info;
  }
  const account = lookupAccount(text);
  const report = /\b(dispute|contest|challenge|flag|report)\b/i.test(text);
  if (
    !account ||
    (!report && !/\b(pay|settle|take care of|cover|handle)\b/i.test(text))
  )
    return "Which provider and chore did you mean?";
  if (account.id === "electric" && report)
    return "I can only dispute the duplicate therapy charge.";
  const chore =
    account.id === "electric" ? "pay-electric-bill" : report ? dispute : pay;
  try {
    await startRunInBackground(chore, "me", text);
    return "I’ll check " + account.name + " and ask before I submit anything.";
  } catch (error) {
    if (
      error instanceof Error &&
      /^I (already have a receipt|’m already)/.test(error.message)
    )
      return error.message;
    return "I couldn’t start another request. Text status to check.";
  }
}
