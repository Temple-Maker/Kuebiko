import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { read } from "../store";
import { config } from "../config";
import { verifiedMailRequest } from "./mail";
import { active, current, get, save, type Context, type Job } from "./state";
import { safeWebUrl } from "./urls";

type Controls = {
  start: (job: Job) => string;
  timeout: number;
  secret: RegExp;
  noMoney: RegExp;
};

const stale =
  "I couldn’t match that reply to the current question. I haven’t used it.";
const cityQuestion = /\b(?:city|town)\b/i;
function clarification(question: string) {
  return cityQuestion.test(question)
    ? "I left the field unchanged. Which city should I enter?"
    : "I left the field unchanged. What should I enter?";
}
const stopped = "I’ve asked the browser to stop.";
const claimed =
  "Submission may already have started. Check the result before trying again.";
const onHold =
  "I’ll keep this on hold. Let me know when you’re ready to continue.";

function stopRequested(s: string) {
  return (
    /^(?:(?:can|could|would) you )?(?:please )?(?:stop|cancel|never ?mind|no|forget it|start over)(?: (?:the |this |my )?(?:web |browser )?(?:task|request|form|submission|it))?(?: please)?(?:$|[,.!;—-]|\s+(?:now|that|this|and|because)\b)/i.test(
      s,
    ) ||
    /\b(?:i(?:'ve| have)? changed my mind|(?:do not|don't|dont|never) (?:go ahead|continue|submit|send|enter|fill|book|proceed)|(?:i need to|let's) start over|wrong (?:site|clinic|form|provider|website))\b/i.test(
      s,
    )
  );
}

// The reminder handler gets first choice of a cancellation. If it couldn't
// resolve one, a reply to its list or question cannot stop a background job.
function reminderContext(ctx: Context) {
  const channel = ctx.by === "photon" ? "photon" : "console";
  const thread = read().messages.filter((m) => m.channel === channel);
  const prompt = ctx.parentMessageId
    ? thread.findLast((m) => m.providerId === ctx.parentMessageId)
    : thread.at(-2);
  if (!prompt || prompt.direction !== "out" || prompt.failed) return false;
  if (/\b(?:reminders?|remind you)\b/i.test(prompt.text)) return true;
  // A time choice (“Do you mean 8 AM or 8 PM?”) can omit the subject.
  if (!/^Do you mean /i.test(prompt.text)) return false;
  const request = thread[thread.indexOf(prompt) - 1];
  return (
    request?.direction === "in" &&
    /\b(?:reminders?|(?:remind|ping|nudge|notify|alert) me)\b/i.test(
      request.text,
    )
  );
}

const explicitWebStop =
  /^(?:(?:can|could|would) you )?(?:please )?(?:stop|cancel) (?:the |this |that |my )?(?:(?:web|browser) (?:task|request|form|submission)|browser|form|submission)(?:$|[,.!?;—-]| (?:please|now|because|and)\b)|\b(?:don't|dont|do not|never) (?:submit|fill|enter|book|proceed)\b|\bwrong (?:site|clinic|form|provider|website)\b/i;

const statusRequest = /^(?:web (?:task )?status|status of my web task)[?.!]?$/i;
const resumeRequest =
  /^(?:(?:please |let's )?(?:resume|continue|go back to|back to)(?: (?:the |my |that |this )?(?:web |browser )?(?:form|task|request|question))?|(?:(?:i'm|i am|im) )?ready(?: to continue)?(?: now)?|where were we|what (?:do you (?:still )?need|were you asking))(?:,? please)?[?.!]?$/i;
const holdRequest =
  /^(?:please )?(?:pause|wait|hold on|hang on|not (?:yet|now)|give me (?:a|one) (?:minute|second))\b/i;
const aside =
  /[?？]|^(?:(?:actually|okay|ok|hey|also)[, ]+)?(?:did|do|does|has|have|had|is|are|was|were|will|would|can|could|should|may|what|when|where|who|whose|which|how|why|any|tell|show|find|search|look|read|check|write|draft|open|book|schedule|remind|research|list|add|call|send|message|text|email|please|help|status|thanks?|thank|hi|hello|yes|sure|ok|okay|go ahead|approve|deny|confirm|cancel|stop|ignore|instead|actually|new (?:task|question))\b/i;

// These are whole answers to the site question, never keywords inside a turn.
const siteYes =
  /^(?:yes|yeah|yep|yup|sure|ok|okay|please do|go ahead|sounds good|that's (?:it|right|correct|the one|the right (?:site|place))|use (?:it|that site)|correct)(?:,? (?:please|thanks|go ahead|please do|that's (?:it|right)))?[.!]?$/i;
const siteNo =
  /^(?:no|nope|nah|(?:no,? )?(?:that's )?(?:not (?:it|right|that one|that site|the right (?:place|site))|(?:the )?wrong (?:one|site|clinic|place|website))|(?:please )?(?:stop|cancel|never ?mind|forget it|don't open it|don't|stop the (?:web )?task|cancel (?:it|the request))|i(?:'ve)? changed my mind)(?:,? (?:thanks|thank you|please))?[.!]?$/i;

const unsafeLabel =
  /\b(?:and|or|but|then|if|not|no|maybe|later|wait|never|don['’]?t|my|your|the|to|it|search|open|find|browse|browser|internet|tools?|visit|website|web|look|delete|run|change|schedule|submit|confirm|send|buy|pay|click|email|call|cancel|stop|approve|book|save|continue|ignore|instead)\b/i;

function cityValue(text: string) {
  const city = text
    .replace(
      /^(?:(?:please )?(?:use|enter|put down)|my (?:city|town) is|i live in|i['’]m in|it['’]s|the city is) +/i,
      "",
    )
    .replace(/[.!]$/, "")
    .replace(/,? please$/i, "");
  if (
    city.length > 60 ||
    aside.test(city) ||
    unsafeLabel.test(city) ||
    siteYes.test(city) ||
    !/^(?:[\p{L}][\p{L}\p{M}]*(?:['’-][\p{L}\p{M}]+)*\.?)(?: [\p{L}][\p{L}\p{M}]*(?:['’-][\p{L}\p{M}]+)*){0,3}$/u.test(
      city,
    ) ||
    /\b(?:i|me|you|we|a|is|in|this|that|here|there|unless|perhaps|probably|think|guess|either|same|before|idk|nope|nah|yes|yeah|yep|yup|hold|pause|resume|ready|skip|pass|use|enter|answer|ask|saved|address|tomorrow|today)\b/i.test(
      city,
    )
  )
    return "";
  return city;
}

// Infer a field reply only when the question provides a matching type. An
// unrelated turn should reach the agent. Free-form answers stay explicit.
function fieldValue(text: string, question: string): string | undefined {
  const literal = /^answer\s*:\s*(.*)$/i.exec(text);
  if (cityQuestion.test(question)) {
    if (
      !literal &&
      aside.test(text) &&
      !/^please (?:use|enter|put down) /i.test(text)
    )
      return;
    if (
      /\b(?:state|zip|e-?mail|postal|phone|country|province)\b/i.test(question)
    )
      return "";
    return cityValue(literal?.[1].trim() ?? text);
  }
  if (literal) return literal[1].trim();
  const value = text.replace(
    /^(?:(?:please )?(?:use|enter|put down)\s+(?:the name\s+)?|my (?:name|email|phone number) is\s+)/i,
    "",
  );
  if (aside.test(value) || /^(?:the browser|the web|a search)\b/i.test(value))
    return;
  // A short label can be a complete answer even if the site did not offer
  // a list of choices. Keep actions, qualifications and questions out.
  const short = value.replace(/[.!]$/, "");
  if (
    (/^(?:please )?(?:use|enter|put down)\s+/i.test(text) ||
      /\b(?:colou?r|shade|hue)\b/i.test(question)) &&
    short.length <= 60 &&
    /^[\p{L}\p{M}\d'-]+(?: [\p{L}\p{M}\d'-]+){0,3}$/u.test(short) &&
    !unsafeLabel.test(short)
  )
    return short;
  if (/\be-?mail\b/i.test(question) && z.email().safeParse(value).success)
    return value;
  if (
    /\b(?:phone|mobile|telephone|callback)\b/i.test(question) &&
    /^\+?[\d() .-]{7,22}$/.test(value) &&
    /^\d{7,15}$/.test(value.replace(/\D/g, ""))
  )
    return value;
  if (
    /\b(?:zip|postal code|how many|number of|quantity|age)\b/i.test(question) &&
    /^\d{1,6}(?:-\d{4})?$/.test(value)
  )
    return value;
  if (
    /\b(?:time|when|date|day|slot)\b/i.test(question) &&
    /^(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|today|tomorrow|\d{1,4}[/-]\d{1,2}(?:[/-]\d{1,4})?|\d{1,2}(?::\d\d)?(?: ?[ap]m)?)(?: (?:at )?\d{1,2}(?::\d\d)?(?: ?[ap]m)?)?$/i.test(
      value,
    )
  )
    return value;
  if (
    /\b(?:name|country|state|province)\b/i.test(question) &&
    /^(?:[\p{Lu}\p{Lo}][\p{L}\p{M}'’.-]*)(?: [\p{Lu}\p{Lo}][\p{L}\p{M}'’.-]*){0,4}$/u.test(
      value,
    )
  )
    return value;
  if (
    value.length <= 64 &&
    Array.from(question.matchAll(/["“]([^"“”]+)["”]/g)).some(
      (m) => m[1].toLowerCase() === value.toLowerCase(),
    )
  )
    return value;
  return "";
}

// The host reads as soon as the answer appears, then removes it. Publish a
// complete file once and keep a content-free marker after consumption.
function publishAnswer(dir: string, q: string, value: string) {
  const temp = path.join(
    /*turbopackIgnore: true*/ dir,
    ".answer-" + randomUUID(),
  );
  try {
    fs.writeFileSync(temp, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    fs.writeFileSync(path.join(dir, "answered-" + q), "", {
      flag: "wx",
      mode: 0o600,
    });
    if (
      fs.existsSync(path.join(dir, "stop")) ||
      fs.existsSync(path.join(dir, "claimed"))
    )
      return stale;
    fs.linkSync(temp, path.join(dir, "answer-" + q));
    return "Thanks, I’ll continue.";
  } catch {
    return "I couldn’t save that answer. I haven’t used it.";
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

// The first site suggestion goes through the chat reply. A later review
// returns status.detail instead. Only these complete messages can be targets.
function currentQuestion(
  text: string,
  ctx: Context,
  at: number,
  detail: string,
  siteUrl?: string,
) {
  const { messages } = read();
  const phone = ctx.by === "photon";
  const thread = messages.filter(
    (m) => m.channel === (phone ? "photon" : "console"),
  );
  const answer = thread.at(-1);
  const prompt = thread.at(-2);
  if (
    !answer ||
    answer.direction !== "in" ||
    answer.text !== text ||
    answer.privateKind ||
    answer.reactionTo ||
    !prompt ||
    prompt.direction !== "out" ||
    prompt.failed ||
    prompt.privateKind ||
    prompt.notification ||
    prompt.phoneOffer ||
    prompt.callbackOffer ||
    !(
      at <= Date.parse(prompt.at) &&
      Date.parse(prompt.at) <= Date.parse(answer.at) &&
      Date.parse(answer.at) <= Date.now()
    ) ||
    (prompt.text !== detail &&
      prompt.text !==
        (siteUrl
          ? "I found " +
            siteUrl +
            "\nIs that the right place? I haven’t shared anything with the site."
          : clarification(detail)))
  )
    return false;
  if (!phone) return true;
  return (
    answer.id === ctx.photonId &&
    verifiedMailRequest(text, ctx) &&
    prompt.mocked === false &&
    typeof prompt.providerId === "string" &&
    !!prompt.providerId.trim() &&
    (ctx.parentMessageId === undefined ||
      ctx.parentMessageId === prompt.providerId) &&
    Date.parse(prompt.at) <= Date.parse(ctx.sentAt!) &&
    !messages.some(
      (m) =>
        m.id === prompt.providerId ||
        m.providerId === answer.id ||
        (m !== prompt &&
          (m.providerId === prompt.providerId || m.id === prompt.id)),
    )
  );
}

// Only the original conversation can answer or resume an outstanding
// question. Keep the explicit emergency stop from the other trusted UI.
export function handleWebTurn(
  text: string,
  ctx: Context,
  controls: Controls,
): string | undefined {
  const job = current();
  if (!job || !["web", "photon"].includes(ctx.by)) return;
  const { dir, meta, status } = job;
  const s = text
    .trim()
    .normalize("NFKC")
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ");
  const emergency = /^stop web task$/i.test(s);
  if (ctx.by !== meta.by && !emergency) return;
  if (
    !active(status) &&
    !statusRequest.test(s) &&
    !(resumeRequest.test(s) && /\b(?:form|web task|browser)\b/i.test(s))
  )
    return;
  const phone = ctx.by === "photon";
  if (phone && !verifiedMailRequest(text, ctx)) return stale;
  if (!active(status)) return status.detail;
  const now = Date.now();
  const sent = phone ? Date.parse(ctx.sentAt!) : now;
  const exists = (name: string) => fs.existsSync(path.join(dir, name));
  const q = status.question;
  const waiting = status.status === "needs_input";
  const site = waiting && q === "site";
  const spec = site ? get<Job>(dir, "request.json") : undefined;
  const matchesQuestion = () =>
    currentQuestion(text, ctx, status.at, status.detail, spec?.url);
  if (sent < meta.started) return stale;
  if (
    phone &&
    waiting &&
    ctx.parentMessageId !== undefined &&
    !matchesQuestion()
  )
    return stale;
  const stop = () => {
    save(dir, "stop", true);
    if (exists("claimed")) return claimed;
    if (q === "site") {
      save(dir, "status.json", {
        status: "failed",
        detail: "Stopped before I opened the site.",
        events: status.events,
        at: now,
      });
      return "Stopped before I opened the site.";
    }
    return stopped;
  };
  const explicit = explicitWebStop.test(s);
  const cancel = explicit || stopRequested(s);
  if (
    cancel &&
    !explicit &&
    !/^(?:please )?stop[.!]*$/i.test(s) &&
    reminderContext(ctx)
  )
    return "Did you mean a reminder or the web task? I haven’t canceled either.";
  const fieldNo =
    waiting && !site && /^no(?:,? (?:thanks|thank you))?[.!]?$/i.test(s);
  // A conversational no belongs to one proposal. The explicit emergency
  // stop still works from the other trusted UI and while a task is paused.
  if (
    emergency ||
    (!site && !fieldNo && cancel) ||
    (!waiting && holdRequest.test(s))
  )
    return stop();
  const review =
    statusRequest.test(s) ||
    /^(?:status|how's it going|any updates?)[?.!]?$/i.test(s);
  const resume = resumeRequest.test(s);
  if (!waiting) return review || resume ? status.detail : undefined;
  const singleLine = !/[\p{C}\p{Zl}\p{Zp}]/u.test(text);
  const finalReview = !site && status.review;
  const confirm =
    finalReview === "book"
      ? /^(?:please )?confirm (?:the |my |this )?booking[.!]?$/i
      : /^(?:please )?submit (?:the |my |this )?form[.!]?$/i;
  const approve =
    singleLine && (site ? siteYes.test(s) : !!finalReview && confirm.test(s));
  const decline = singleLine && (fieldNo || (site && siteNo.test(s)));
  const hold = holdRequest.test(s);
  const value =
    site || finalReview ? undefined : fieldValue(text.trim(), status.detail);
  const unrelated =
    !review && !resume && !hold && !approve && !decline && value === undefined;
  if (unrelated && !site && !finalReview) return;
  if (exists("claimed")) return claimed;
  if (exists("stop")) return stopped;
  if (
    !q ||
    (!site && !z.uuid().safeParse(q).success) ||
    !Number.isSafeInteger(meta.started) ||
    !Number.isSafeInteger(status.at) ||
    !(meta.started <= status.at && status.at <= sent)
  )
    return stale;
  // scripts/web-host.ts waits four minutes per question and eight per job.
  // Reviewing a question cannot extend either deadline.
  const expires = site
    ? meta.started + 300_000
    : Math.min(
        status.at + 240_000,
        meta.started + Math.min(controls.timeout, 480_000),
      );
  if (now >= expires && unrelated) return;
  if (now >= expires)
    return "This web question has expired. I haven’t used that reply.";
  if (phone) {
    const latest = read().messages.findLast((m) => m.channel === "photon");
    if (
      !latest ||
      latest.direction !== "in" ||
      latest.id !== ctx.photonId ||
      latest.privateKind ||
      latest.reactionTo
    )
      return stale;
  }
  if (exists("answered-" + q) || exists("answer-" + q))
    return "I’m already working on your answer.";
  // Other tools (e.g. the task list) can reply before controlWeb is reached.
  // A bare yes to that later turn must not choose an older site proposal.
  if (finalReview && unrelated) {
    // A generic yes and an answer to another question are never a submission.
    if (singleLine && siteYes.test(s)) return status.detail;
    return;
  }
  if (hold || unrelated) {
    save(dir, "held", q);
    if (hold || cancel || /^(?:yes|no|okay|sure|yep|nope|yeah)\b/i.test(s))
      return onHold;
    return;
  }
  if (resume || review) {
    if (resume) save(dir, "held", null);
    return status.detail;
  }
  if (get<string>(dir, "held") === q) return onHold;

  // Recheck the question immediately before delivery. A new question or
  // a stop in the meantime must never receive an older reply.
  const latest = current();
  if (
    latest?.meta.id !== meta.id ||
    latest.meta.by !== meta.by ||
    latest.meta.started !== meta.started ||
    latest.status.status !== "needs_input" ||
    latest.status.question !== q ||
    latest.status.at !== status.at ||
    latest.status.detail !== status.detail ||
    latest.status.host !== status.host ||
    latest.status.review !== status.review ||
    Date.now() >= expires ||
    exists("stop") ||
    exists("claimed")
  )
    return stale;
  if ((phone || site || finalReview) && !matchesQuestion()) return stale;
  if (fieldNo && decline) return stop();
  if (finalReview) {
    if (!approve || (!phone && ctx.webReviewId !== q)) return stale;
    const channel = phone ? "photon" : "console";
    const prompt = read()
      .messages.filter((m) => m.channel === channel)
      .at(-2);
    if (prompt?.text !== status.detail) return stale;
    return publishAnswer(dir, q, "approve-" + finalReview);
  }
  if (site) {
    if (
      (!approve && !decline) ||
      !spec?.url ||
      spec.id !== meta.id ||
      spec.by !== meta.by ||
      spec.started !== meta.started ||
      !safeWebUrl(spec.url) ||
      new URL(spec.url).hostname !== status.host ||
      status.detail !==
        "I found " + status.host + ". Is this the right site? " + spec.url
    )
      return stale;
    if (
      approve &&
      (process.env.KUEBIKO_WEB_TASKS !== "1" ||
        !config.notte.apiKey ||
        process.env.NOTTE_PAUSED === "1")
    )
      return "The browser is unavailable. I haven’t opened the site.";
    try {
      fs.writeFileSync(path.join(dir, "site-choice"), "", {
        flag: "wx",
        mode: 0o600,
      });
    } catch {
      return stale;
    }
    if (exists("stop") || exists("claimed") || get<string>(dir, "held") === q)
      return stale;
    if (decline) return stop();
    save(dir, "status.json", {
      status: "failed",
      detail: "Site chosen.",
      events: status.events,
      at: now,
    });
    return controls.start({ ...spec, started: now });
  }
  if (
    !value ||
    value.length > 900 ||
    /[\p{C}\p{Zl}\p{Zp}]|https?:|www\./iu.test(value)
  )
    return clarification(status.detail);
  if (controls.secret.test(text) || controls.noMoney.test(text))
    return "Please leave out passwords, payment data and secret codes.";
  return publishAnswer(dir, q, value);
}
