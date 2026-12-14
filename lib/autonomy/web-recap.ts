import { z } from "zod";
import { config } from "../config";
import { callbackHistory } from "../personal/followups";
import { matchesInbound, pairing } from "../personal/tasks";
import { read, type DB, type Message } from "../store";
import { current, type Context, type Progress } from "./state";

export const webStatusFallback =
  "I can’t confirm the outcome from what I have here. I haven’t taken any new action.";

function normalize(text: string) {
  return text
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .replace(/[?!.]+$/, "")
    .replace(
      /^(?:(?:hey|so|wait|also|florence),? )?(?:please |(?:can|could) you (?:please )?tell me )?/,
      "",
    );
}

// A pronoun can refer to the most recent exchange. It isn't an explicit
// reference to a form and cannot bridge an unrelated topic.
function question(text: string) {
  if (text.length > 500 || /[\r\n]/.test(text)) return;
  const q = normalize(text);
  // Ask about a callback itself, separately from whether a form went through.
  const callback = q.replace(
    /\b(?:(?:the|my|our|this|that) )?(?:last )?call[ -]?back(?: request)?\b/,
    "it",
  );
  if (
    (callback !== q &&
      /^(?:(?:any (?:news|updates?)|do you have (?:any news|an update|any updates)) (?:on|about) it|what happened (?:to|with) it|how did it go|what(?:'s| is) (?:the status of|the latest on|going on with) it|where (?:are we|do things stand) with it|it status)$/.test(
        callback,
      )) ||
    /^(?:did the (?:office|clinic) (?:ever )?call (?:me|us) back|did (?:i|we) (?:ever )?get (?:a|the|that) call[ -]?back)$/.test(
      q,
    )
  )
    return { explicit: true, callback: true };
  const named = q.replace(
    /\b(?:(?:the|my|our|this|that|your) )?(?:last )?(?:(?:(?:web|online|appointment|contact|callback|clinic) )?form(?: submission)?|(?:appointment|callback) request|callback|submission|web task)\b/,
    "it",
  );
  const explicit = named !== q;
  const subject = named
    .replace(/\b(?:this|that)\b/, "it")
    .replace(
      /^(?:do (?:you|we) know|can you (?:check|tell)) (?:if|whether) it went through$/,
      "did it go through",
    )
    .replace(
      /^(?:any (?:news|updates?) (?:on|about) it|how did it go)$/,
      "what happened",
    );
  if (
    /^(?:what (?:happened|went wrong)(?: (?:to|with|on) it)?|what caused it to fail|what was wrong with it)$/.test(
      subject,
    ) ||
    /^(?:why did it fail(?: to (?:submit|send|go through))?|why (?:didn't it|did it not) (?:work|send|submit|go through)|why was it rejected|why wasn't it (?:sent|submitted|accepted)|(?:do you know|did you figure out) why it failed)$/.test(
      subject,
    ) ||
    /^(?:did (?:it (?:actually |ever )?(?:go through|work|fail|send|submit)|you (?:manage to )?(?:submit|send|file) it|(?:they|the office|the clinic|the site) (?:get|receive) it)|(?:was it|has it been) (?:submitted|sent|received|accepted|rejected|successful)|have you (?:submitted|sent) it)$/.test(
      subject,
    ) ||
    /^(?:what (?:was|is) the (?:validation )?error|(?:which|what) field (?:failed(?: validation)?|was (?:invalid|required|rejected))|did (?:we|you) get (?:a )?(?:receipt|confirmation))(?: (?:for|on|with) it)?$/.test(
      subject,
    )
  )
    return { explicit };
}

// A named site or an unfamiliar form can still be a status question. Stop
// before planning, but never use an arbitrary name to select private history.
export function isWebStatusQuestion(text: string): boolean {
  if (question(text)) return true;
  if (text.length > 500 || /[\r\n]/.test(text)) return false;
  const q = normalize(text);
  if (
    /[?!;]/.test(q) ||
    /\b(?:e-?mail|inbox|invoice|charge|bill(?:ing)?|payment|paid|copay|refund|card|booking|reservation|calendar|order|shipment|transfer|reminder|package|dispute)\b/.test(
      q,
    )
  )
    return false;
  if (
    !/^(?:why (?:did|didn't|was|wasn't)|did|was|has|have|what (?:happened|went wrong)|which field|do you know (?:if|why|whether))\b/.test(
      q,
    )
  )
    return false;
  const form =
    /\b(?:forms?|submission|callback|web task|submit(?:ted)?)\b/.test(q);
  if (!form && /\b(?:appointment|visit|schedule|meeting)\b/.test(q))
    return false;
  if (
    /\b(?:and|then|please) (?:try|send|submit|pay|retry|resubmit|book|schedule|do|go)\b/.test(
      q,
    )
  )
    return false;
  return (
    (form &&
      /\b(?:happened|wrong|fail(?:ed)?|submit(?:ted)?|rejected|sent|send|receive[ds]?|accepted|error|invalid|required|work|go through|went through)\b/.test(
        q,
      )) ||
    /^did (?:it|that|this) (?:go through|fail|work) (?:at|on|with|for) .+$/.test(
      q,
    )
  );
}

const noReceipt = "I have no receipt confirming submission.";
const unknownField =
  "The site reported an error. I can’t tell which field, if any, caused it. " +
  noReceipt;
const verification = "The site asked for human verification. " + noReceipt;
const receipts = new Set([
  "Appointment request received. No appointment time has been confirmed.",
  "Google Forms recorded your response.",
  "The site confirmed receipt of your submission.",
  "Booking confirmed. The site showed an appointment date and time.",
]);
const stopped = new Set([
  "The form, contact details or permission changed. I stopped without submitting.",
  "I stopped before submitting.",
  "The browser timed out before submission.",
  "I couldn’t finish this on the public page. I didn’t submit.",
  "I stopped because I couldn’t verify that action was safe and part of your request. I didn’t submit.",
  "This page needs your own sign-in. I didn’t submit anything.",
  "I couldn’t complete this on the public page. I didn’t submit anything.",
  "That step didn’t advance the form. I stopped without submitting.",
  "I reached the step limit. I stopped without submitting.",
]);

// Only host-generated outcome categories may be repeated. Never return
// free-form page observations, entered values, or provider error strings.
function describe(s: Progress) {
  if (
    s.question ||
    s.phoneOffer ||
    s.callbackOffer ||
    typeof s.detail !== "string" ||
    !s.detail.trim() ||
    s.detail.includes("?") ||
    s.detail.startsWith("From the page · ")
  )
    return;
  if (s.status === "succeeded") {
    if (s.diagnosis) return;
    const result = s.detail.replace(/ Reference ending in [A-Z0-9]{4}\.$/, "");
    if (receipts.has(result)) return result;
    if (
      s.detail ===
      "I filled the fields without submitting. The private session has closed. A new request will start a new session." ||
      s.detail ===
      "I filled the fields in a private session without submitting. The session has closed. Ask me to submit if you want me to send the form."
    )
      return "I filled the form in a private session and closed it without submitting.";
    return;
  }
  if (s.status === "uncertain")
    return "I couldn’t verify whether it went through. " + noReceipt;
  if (s.status !== "failed") return;
  if (s.detail === "Web task expired.")
    return "The browser task timed out. " + noReceipt;
  if (s.detail === "I couldn’t finish the browser task. Nothing was confirmed.")
    return s.detail;
  if (
    s.detail ===
    "The site rejected the request or flagged a field for correction."
  )
    return unknownField;
  if (
    s.detail ===
    "The site showed a submission error. Please check the form for details."
  )
    return (
      "The site reported a submission error without a specific cause. " +
      noReceipt
    );
  if (s.detail === "The site flagged a required field. Please review the form.")
    return (
      "The site flagged a required field but didn’t identify which one. " +
      noReceipt
    );
  if (
    s.detail ===
    "The site asks for human verification. Please open the form yourself."
  )
    return verification;
  // assessWebResult subtracts pre-existing warnings before composing detail.
  // diagnosis is a snapshot of every flag, including ones already present.
  const delta =
    /^The site (flagged|marked) ((?:the (?:name|email address|phone number|comments)|SMS consent)(?: and (?:the (?:name|email address|phone number|comments)|SMS consent))?)(\. Please check the form\.| as required\. Please review the form\.)$/.exec(
      s.detail,
    );
  if (delta) {
    const [, verb, names, ending] = delta;
    if (verb === "marked" && ending.startsWith(" as required"))
      return "The site marked " + names + " as required. " + noReceipt;
    if (verb === "flagged" && ending.startsWith("."))
      return "The site flagged " + names + ". " + noReceipt;
  }
  if (stopped.has(s.detail)) return s.detail;
}

const freshMs = 5 * 60_000;
const timestamp = z.iso.datetime({ offset: true });
function signed(db: DB, m: Message | undefined, at: number) {
  const sentAt = m?.photonOrigin?.sentAt;
  if (
    !m ||
    !sentAt ||
    !timestamp.safeParse(sentAt).success ||
    !matchesInbound(db, m.text, { by: "photon", photonId: m.id, sentAt })
  )
    return false;
  const sent = Date.parse(sentAt),
    received = Date.parse(m.at);
  return sent <= received && received <= at && at - sent < freshMs;
}

function accepted(db: DB, reply: Message) {
  return (
    reply.mocked === false &&
    !!reply.providerId?.trim() &&
    !db.messages.some(
      (m) =>
        m.id === reply.providerId ||
        (m !== reply && m.providerId === reply.providerId),
    )
  );
}

// A sequence like “Did that go through?” → recap → “Why did it fail?”
// stays on the same subject only while every intervening turn is verified.
function continuous(
  db: DB,
  thread: Message[],
  report: Message,
  outcome: string,
  sent: number,
) {
  const turns = thread.slice(thread.indexOf(report) + 1, -1);
  if (turns.length % 2 !== 0) return false;
  let after = Date.parse(report.at);
  for (let i = 0; i < turns.length; i += 2) {
    const ask = turns[i],
      reply = turns[i + 1];
    const received = Date.parse(ask.at),
      answered = Date.parse(reply.at);
    if (
      ask.direction !== "in" ||
      ask.privateKind ||
      ask.failed ||
      ask.mocked ||
      !question(ask.text) ||
      reply.direction !== "out" ||
      reply.text !== outcome ||
      reply.failed ||
      reply.mocked ||
      reply.privateKind ||
      reply.notification ||
      reply.callbackOffer ||
      reply.phoneOffer ||
      !(after <= received && received <= answered && answered <= sent) ||
      !reply.id ||
      !ask.id ||
      db.messages.some(
        (m) =>
          (m.id === reply.id && m !== reply) || (m.id === ask.id && m !== ask),
      )
    )
      return false;
    if (
      report.channel === "photon" &&
      (!signed(db, ask, received) ||
        !(after <= Date.parse(ask.photonOrigin!.sentAt)) ||
        reply.replyTo !== ask.id ||
        !accepted(db, reply) ||
        db.messages.some((m) => m !== reply && m.replyTo === ask.id))
    )
      return false;
    after = answered;
  }
  return true;
}

/** Inspect the latest completed public web task and its matching report only. */
export function webRecap(text: string, ctx: Context): string | undefined {
  const intent = question(text);
  if (!intent || (ctx.by !== "photon" && ctx.by !== "web")) return;
  try {
    const job = current();
    if (!job || job.meta.by !== ctx.by) return;
    const { meta, status } = job;
    if (
      !Number.isSafeInteger(meta.started) ||
      !Number.isSafeInteger(status.at) ||
      meta.started > status.at
    )
      return;
    const outcome = describe(status);
    if (!outcome) return;
    const db = read(),
      phone = ctx.by === "photon",
      now = Date.now();
    const channel = phone ? "photon" : "console";
    const thread = db.messages.filter((m) => m.channel === channel);
    const input = thread.at(-1);
    const reports = db.messages.filter(
      (m) => m.id === meta.id + "-" + status.at,
    );
    const report = reports[0];
    if (
      !input ||
      input.direction !== "in" ||
      input.text !== text.trim() ||
      input.failed ||
      input.mocked ||
      input.privateKind ||
      !input.id ||
      db.messages.filter((m) => m.id === input.id).length !== 1 ||
      reports.length !== 1 ||
      report.channel !== channel ||
      report.direction !== "out" ||
      report.text !== status.detail ||
      report.failed ||
      report.mocked ||
      report.privateKind ||
      report.phoneOffer ||
      report.callbackOffer ||
      report.notification ||
      report.replyTo
    )
      return;
    const received = Date.parse(input.at),
      reported = Date.parse(report.at);
    if (
      !(
        status.at <= reported &&
        reported <= received &&
        received <= now &&
        now - received < freshMs
      )
    )
      return;
    const source = thread
      .slice(0, thread.indexOf(report))
      .findLast(
        (m) => m.direction === "in" && Date.parse(m.at) <= meta.started,
      );
    if (
      !source ||
      source.failed ||
      source.mocked ||
      meta.started - Date.parse(source.at) >= freshMs
    )
      return;
    if (phone) {
      const p = config.photon;
      if (
        p.mock !== false ||
        !p.apiKey ||
        !p.webhookSecret ||
        !pairing(db) ||
        input.id !== ctx.photonId ||
        ctx.sentAt !== input.photonOrigin?.sentAt ||
        !signed(db, input, now) ||
        !(reported <= Date.parse(ctx.sentAt!)) ||
        !accepted(db, report)
      )
        return;
      // Terminal reports do not contain a recipient. Bind the original
      // signed request (including a callback approval) to today's pairing.
      if (!signed(db, source, meta.started)) return;
    } else if (
      ctx.parentMessageId !== undefined ||
      ctx.photonId !== undefined ||
      ctx.sentAt !== undefined
    )
      return;
    // A direct reply to the report explicitly names it, even after another
    // topic. A reply to a recap must still belong to that same conversation.
    const parent = ctx.parentMessageId ?? undefined;
    if (intent.callback) {
      if (!phone || input.reactionTo || input.reactionSource) return;
      const history = callbackHistory(db, report, Date.parse(ctx.sentAt!));
      if (
        !history ||
        (parent !== undefined &&
          parent !== report.providerId &&
          parent !== history.parent)
      )
        return;
      if (!history.update) return outcome;
      const reported =
        history.update === "called"
          ? "You told me the office called you back"
          : "You told me you no longer needed the callback";
      return (
        reported +
        ", so I stopped following up. I still have no receipt for the online request."
      );
    }
    if (parent !== undefined) {
      if (parent === report.providerId) return outcome;
      if (parent !== thread.at(-2)?.providerId) return;
    } else if (intent.explicit) return outcome;
    else if (now - status.at >= 15 * 60_000) return;
    if (
      !continuous(
        db,
        thread,
        report,
        outcome,
        phone ? Date.parse(ctx.sentAt!) : received,
      )
    )
      return;
    return outcome;
  } catch {
    // No alternate source of truth for an absent or damaged local record.
    return;
  }
}
