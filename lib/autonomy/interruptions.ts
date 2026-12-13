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
  "That reply doesn’t match the current request. Ask for web task status.";
const clarify =
  "I left the field unchanged. To supply its value, reply “answer: …” or ask for web task status.";
const stopped = "I’ve asked the browser to stop.";
const claimed =
  "Submission may already have started. Check the result before trying again.";
const onHold =
  "The question is on hold. Say “resume the web task” to review it before the session expires.";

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

const statusRequest = /^(?:web (?:task )?status|status of my web task)[?.!]?$/i;
const resumeRequest =
  /^(?:(?:please |let's )?(?:resume|continue|go back to|back to)(?: (?:the |my |that |this )?(?:web |browser )?(?:form|task|request|question))?|where were we|what (?:do you (?:still )?need|were you asking))[?.!]?$/i;
const holdRequest =
  /^(?:please )?(?:pause|wait|hold on|hang on|not (?:yet|now)|give me (?:a|one) (?:minute|second))\b/i;
const aside =
  /[?？]|^(?:(?:actually|okay|ok|hey|also)[, ]+)?(?:did|do|does|has|have|had|is|are|was|were|will|would|can|could|should|may|what|when|where|who|whose|which|how|why|any|tell|show|find|search|look|read|check|write|draft|open|book|schedule|remind|research|list|add|call|send|message|text|email|please|help|status|thanks?|thank|hi|hello|yes|sure|ok|okay|go ahead|approve|deny|confirm|cancel|stop|ignore|instead|actually|new (?:task|question))\b/i;

// Infer a field reply only when the question provides a matching type. An
// unrelated turn should reach the agent. Free-form answers stay explicit.
function fieldValue(text: string, question: string): string | undefined {
  const literal = /^answer\s*:\s*(.*)$/i.exec(text);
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
    !/\b(?:and|or|but|then|if|not|no|maybe|later|wait|never|don['’]?t|my|your|the|to|it|search|open|find|browse|browser|internet|tools?|visit|website|web|look|delete|run|change|schedule|submit|confirm|send|buy|pay|click|email|call|cancel|stop|approve|book|save|continue|ignore|instead)\b/i.test(
      short,
    )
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
    /\b(?:name|city|town|country|state|province)\b/i.test(question) &&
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
  const temp = path.join(dir, "." + randomUUID());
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
    return "I couldn’t save that answer. Please check the web task status.";
  } finally {
    fs.rmSync(temp, { force: true });
  }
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
  if (ctx.by !== meta.by && !/^stop web task$/i.test(s)) return;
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
  if (sent < meta.started) return stale;
  if (stopRequested(s) || (!waiting && holdRequest.test(s))) {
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
  }
  const review =
    statusRequest.test(s) ||
    /^(?:status|how's it going|any updates?)[?.!]?$/i.test(s);
  const resume = resumeRequest.test(s);
  if (!waiting) return review || resume ? status.detail : undefined;
  const site = q === "site";
  const approve =
    site &&
    /^(?:yes|yeah|yep|sure|go ahead|that's (?:it|right)|use (?:it|that site)|correct)[.!]?$/i.test(
      s,
    );
  const hold = holdRequest.test(s);
  const value = site ? undefined : fieldValue(text.trim(), status.detail);
  if (!review && !resume && !hold && !approve && value === undefined) {
    // A subsequent bare yes could be about a different conversation.
    if (site) save(dir, "held", q);
    return;
  }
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
  if (now >= expires)
    return "This web question has expired. I haven’t used that reply.";
  const messages = read().messages.filter(
    (m) => m.channel === (phone ? "photon" : "console"),
  );
  if (
    phone &&
    messages.findLast((m) => m.direction === "in")?.id !== ctx.photonId
  )
    return stale;
  if (exists("answered-" + q) || exists("answer-" + q))
    return "I’m already working on your answer.";
  // Other tools (e.g. the task list) can reply before controlWeb is reached.
  // A bare yes to that later turn must not choose an older site proposal.
  if (hold) save(dir, "held", q);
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
    latest.status.status !== "needs_input" ||
    latest.status.question !== q ||
    latest.status.at !== status.at ||
    exists("stop") ||
    exists("claimed")
  )
    return stale;
  if (site) {
    const spec = get<Job>(dir, "request.json");
    if (
      process.env.KUEBIKO_WEB_TASKS !== "1" ||
      !config.notte.apiKey ||
      process.env.NOTTE_PAUSED === "1"
    )
      return "The browser is unavailable. I haven’t opened the site.";
    if (
      !approve ||
      !spec?.url ||
      spec.id !== meta.id ||
      spec.by !== meta.by ||
      spec.started !== meta.started ||
      !safeWebUrl(spec.url) ||
      new URL(spec.url).hostname !== status.host ||
      !status.detail.split(/\s+/).includes(spec.url)
    )
      return stale;
    const lastReply = messages.findLast(
      (m) => m.direction === "out" && Date.parse(m.at) >= status.at,
    );
    if (
      lastReply &&
      (lastReply.failed ||
        (lastReply.text !== status.detail &&
          !lastReply.text.startsWith("I found " + spec.url + "\n")))
    ) {
      save(dir, "held", q);
      return onHold;
    }
    try {
      fs.writeFileSync(path.join(dir, "site-choice"), "", {
        flag: "wx",
        mode: 0o600,
      });
    } catch {
      return stale;
    }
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
    return clarify;
  if (controls.secret.test(text) || controls.noMoney.test(text))
    return "Please leave out passwords, payment data and secret codes.";
  return publishAnswer(dir, q, value);
}
