import {personal,useConversation} from "./personal";
import {converse} from "./autonomy/assistant";
import { recoverExpiredRuns } from "./care/recovery";
import { handleFeedback } from "./agent/feedback";
import { handleMailText } from "./mailbox";
import { handleCareText, scheduled } from "./care/dialog";
import { booking, form } from "./care/types";
import { newScenario } from "./trust/receipts";
import { recap } from "./agent/recap";
import { answer } from "./family/record";
import { read, update, now } from "./store";
import { lookupAccount, pay, dispute } from "./accounts";
import { decide } from "./trust/approvals";
import { parseApprovalReply } from "./adapters/webhooks";
import { startRunInBackground } from "./runner";

export async function handleInboundText(
  text: string,
  by: string,
  context: { sentAt?: string; approvalId?: string; photonId?: string } = {},
): Promise<string> {
  recoverExpiredRuns();
  text = text.trim();
  const photonId = by === "photon" ? context.photonId : undefined;
  const origin={by,sentAt:context.sentAt,photonId};
  if(process.env.KUEBIKO_AUTONOMY==="1"&&/^help[.!?]?$/i.test(text))return "Tell me what you need. I can help plan an outing, look up openings, work on a public form, send email, or keep track of things. I’ll ask when I need an answer. Purchases are off. Say Bright Steps for the test clinic.";
  const result=await personal(text,origin);
  if(result!==undefined)return result;
  if(useConversation(text))return converse(text,origin);
  if (/^start new demo$/i.test(text)) return newScenario();
  if (/^(?:help|hello|hi|what can you do)[!?.]*$/i.test(text))
    return "I can help with Maya’s Bright Steps visits, forms and copays. Try “Book an appointment”, “Fill out a form”, “What do I owe?” or “What’s in my inbox?” I’ll show details and wait for approval before submitting.";
  const predates = (at: string) =>
    by === "photon" && !(Date.parse(context.sentAt || "") >= Date.parse(at));
  const cancel =
    /^(?:please )?(?:cancel|stop|never mind|nevermind|don['’]t submit|do not submit)(?: (?:my |this |the |that )?(it|this|that|request|task|run|form|paperwork|appointment|booking|visit|payment|dispute))?(?: please)?[.!]?$/i.exec(
      text,
    );
  if (cancel) {
    const target = cancel[1]?.toLowerCase() || "";
    const requested = /^(appointment|booking|visit)$/.test(target)
      ? booking
      : /^(form|paperwork)$/.test(target)
        ? form
        : target === "payment"
          ? pay
          : target === "dispute"
            ? dispute
            : undefined;
    return update((db) => {
      const run = db.runs.findLast(
        (r) =>
          !r.endedAt &&
          (r.status === "running" || r.status === "waiting_approval"),
      );
      if (!run) {
        const pending = db.careDialog;
        if (pending && predates(pending.at))
          return "That message predates the current question. I left it open.";
        const active =
          !pending || pending.stage === "task"
            ? undefined
            : pending.stage === "slot"
              ? booking
              : form;
        if (
          requested === booking &&
          active !== booking &&
          pending?.stage !== "task"
        )
          return "There’s no booking in progress. I can’t cancel a confirmed appointment here.";
        if (requested && requested !== active && pending?.stage !== "task")
          return "I don’t have that request in progress. Nothing changed.";
        delete db.careDialog;
        return "There’s no active browser request. I cleared any open clinic choices.";
      }
      if (
        requested &&
        requested !== run.choreId &&
        !(requested === pay && run.choreId === "pay-electric-bill")
      )
        return "That isn’t the request in progress. Text status to check. Nothing changed.";
      if (predates(run.startedAt)) return "That message predates this request.";
      const approvals = db.approvals.filter((a) => a.runId === run.id);
      if (run.receipt || run.careReceipt || approvals.some((a) => a.used))
        return "The submission has already started. Please wait for the confirmation before trying again.";
      run.cancelRequested = true;
      for (const a of approvals)
        if (a.status === "pending" || a.status === "approved")
          Object.assign(a, {
            status: "denied",
            decidedBy: by,
            decidedAt: now(),
          });
      return "I’ll stop. I haven’t submitted anything.";
    });
  }
  const feedback = await handleFeedback(text);
  if (feedback !== undefined) return feedback;
  const mail = await handleMailText(text, { by, sentAt: context.sentAt });
  if (mail !== undefined) return mail;
  const reply = parseApprovalReply(text);
  const db = read();
  if (
    reply &&
    db.careDialog &&
    !reply.approve &&
    !db.runs.some((r) => !r.endedAt)
  ) {
    return update((data) => {
      if (
        !data.careDialog ||
        data.careDialog.id !== db.careDialog?.id ||
        predates(data.careDialog.at)
      )
        return "That reply doesn’t match the current question. I left it open.";
      delete data.careDialog;
      return "I cleared the clinic request. Nothing was submitted.";
    });
  }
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
    const a = decide(
      pending[0].id,
      reply.approve,
      by,
      context.sentAt,
      photonId,
    );
    if (!a)
      return "That reply didn’t match the current approval. I won’t go ahead on it. Check status for the latest request.";
    return a.status === "approved"
      ? "Thanks. I’ll check the details once more."
      : "I won’t go ahead.";
  }
  const last = db.runs.at(-1);
  if (/^status\b/i.test(text))
    return (
      last?.summary ||
      last?.error ||
      (last?.status === "waiting_approval"
        ? "I’m waiting for your reply to the approval request."
        : (last?.steps.at(-1)?.output as string) ||
          (last
            ? "I’m opening the browser. I’ll ask before submitting."
            : "No runs yet."))
    );
  if (
    /what (did|have) you|why (did|have)|^why|^steps|run cost|cost.*run|how much.*(cost|spend)|what happened/i.test(
      text,
    )
  )
    return last ? recap(last, text) : "No steps yet.";
  if (/https?:|www\.|\b(don’t|don't|do not|never|stop|cancel)\b/i.test(text))
    return "I won’t start anything. Tell me the provider and what you need in your own words.";
  const dialog = handleCareText(
    text,
    by === "photon" ? (context.sentAt ?? "missing") : undefined,
    photonId,
  );
  if (typeof dialog === "string") return dialog;
  if (dialog) {
    const care = dialog.request;
    try {
      await startRunInBackground(
        care.kind === "book" ? booking : form,
        "me",
        text,
        care,
        dialog.photonRequestIds,
      );
      return (
        "I’ll prepare " +
        (care.slot
          ? "the " + care.slot.label + " appointment"
          : "the " +
            (care.kind === "records" ? "records request" : "intake form")) +
        " at Bright Steps. I’ll ask before I submit."
      );
    } catch (error) {
      if (
        error instanceof Error &&
        /^I (?:already|can only|couldn)/.test(error.message)
      )
        return error.message;
      return "I couldn’t open a new request. Text status to check.";
    }
  }
  if (
    !/\b(pay|settle|cover|handle|take care of|dispute|contest|challenge|flag|report)\b/i.test(
      text,
    )
  ) {
    const info = answer(text);
    if (info) {
      const visits =
        /appointment|coming up|upcoming|schedule|calendar|next speech|what.s next/i.test(
          text,
        )
          ? scheduled(db)
          : [];
      return [...visits, info].join("\n");
    }
  }
  const account = lookupAccount(text);
  const report = /\b(dispute|contest|challenge|flag|report)\b/i.test(text);
  if (
    !account ||
    (!report && !/\b(pay|settle|take care of|cover|handle)\b/i.test(text))
  )
    return "Which provider and chore did you mean?";
  if(account.id==="electric" && process.env.KUEBIKO_AUTONOMY==="1") return "I can’t make real payments.";
  if (account.id === "electric" && report)
    return "I can only dispute the duplicate therapy charge.";
  const chore =
    account.id === "electric" ? "pay-electric-bill" : report ? dispute : pay;
  try {
    await startRunInBackground(
      chore,
      "me",
      text,
      undefined,
      photonId ? [photonId] : undefined,
    );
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
