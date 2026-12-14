import { isWebStatusQuestion, webStatusFallback } from "./web-recap";
import { takeOffer, type CallbackOffer } from "./consent";
import { phoneQuestion, numberCheckQuestion } from "./preflight";
import { pairing } from "../personal/tasks";
import { spawn } from "node:child_process";
import { verifiedMailRequest } from "./mail";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config";
import { id, read, update, now } from "../store";
import { sendPhoton } from "../adapters/photon";
import { resolvePublicUrl } from "./urls";
import { discoverSite } from "./discover";
import { handleWebTurn } from "./interruptions";
import {
  active,
  current,
  get,
  root,
  save,
  type Context,
  type Intent,
  type Job,
  type Progress,
} from "./state";

export const noMoney =
  /\b(?:pay|purchase|buy|order now|place (?:an? |the )?order|transfer funds|checkout|check out with|subscribe|renew|donate|deposit|credit card|bank account|wire money)\b/i;
export const secret =
  /\b(?:password|passcode|api[ _-]?key|cvv|cvc|social security|authentication code|private key|bearer |sk-[a-z]|pho_sk_|prim_|whsec_)|(?:\d[ -]*){13,19}/i;
const timeout = 12 * 60000;
async function normalize(target: string) {
  let url = await resolvePublicUrl(target);
  if (!url) return;
  // Google Forms short links can only expand to a public Google Forms view.
  if (new URL(url).hostname === "forms.gle") {
    const r = await fetch(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(4000),
    });
    const dest = r.headers.get("location");
    if (
      !dest ||
      !/^https:\/\/docs\.google\.com\/forms\/[^?#]*\/viewform(?:\?|$)/.test(
        dest,
      )
    )
      return;
    url = await resolvePublicUrl(dest);
  }
  return url;
}
function start(job: Job) {
  const dir = path.join(root(), job.id);
  const already = current();
  if (already && active(already.status))
    return "A web task is still active. Ask for its status or tell me to stop it.";
  if (read().runs.some((r) => !r.endedAt))
    return "The clinic browser is still open. Finish or stop it first.";
  const { id, by, started } = job;
  save(dir, "request.json", job);
  save(dir, "status.json", {
    status: "running",
    detail: "Starting a private browser.",
    host: new URL(job.url!).hostname,
    events: 0,
    at: Date.now(),
  });
  save(root(), "current.json", { id, by, started });
  const env: NodeJS.ProcessEnv = { NODE_ENV: "production" };
  for (const k of [
    "HOME",
    "PATH",
    "TMPDIR",
    "SMOLVM",
    "OPENAI_API_KEY",
    "KUEBIKO_PLANNER_MODEL",
    "TRACEROOT_API_KEY",
    "TRACEROOT_PROJECT_ID",
    "TRACEROOT_ENABLED",
    "NOTTE_API_KEY",
    "NOTTE_API_URL",
    "NOTTE_REQUEST_ORIGIN",
  ])
    env[k] = process.env[k];
  const proc = spawn(
    process.execPath,
    ["--import", "tsx", "scripts/web-host.ts", dir],
    { stdio: "ignore", env, timeout: timeout + 30000 },
  );
  const notify = () => void reportProgress().catch(() => {});
  const poll = setInterval(notify, 1200);
  poll.unref();
  const ended = () => {
    clearInterval(poll);
    const status = get<Progress>(dir, "status.json");
    if (!status || !active(status)) return notify();
    const committed = fs.existsSync(path.join(dir, "claimed"));
    save(dir, "status.json", {
      status: committed ? "uncertain" : "failed",
      detail: committed
        ? "I lost the browser after submitting. Check the site before trying again."
        : "I couldn’t finish the browser task. Nothing was confirmed.",
      events: status.events,
      at: Date.now(),
    });
    notify();
  };
  proc.once("error", ended);
  proc.once("exit", ended);
  return (
    "I’m opening " + new URL(job.url!).hostname + ". I’ll report back here."
  );
}
// Evaluate the user's words before any URL expansion or discovery. An action
// in a URL, a recap question or the planner's own wording is not a request.
export function actionIntent(
  original: string,
  intent: Intent,
): Intent | undefined {
  const words = original
    .replace(/(?:https?:\/\/|(?:^|\s)forms\.gle\/)\S+/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (
    isWebStatusQuestion(words) ||
    /^(?:hey,? )?(?:did|have|has|was|were|why|what happened|how did|do you know if)\b/i.test(
      words,
    )
  )
    return;
  if (intent === "read") return intent;
  if (
    /\b(?:how (?:can|do|would|should|to)|explain|show me how|tell me (?:how|whether|if)|can i|should i|if i|could i|before (?:i|we)|what if|can you check (?:whether|if))\b/i.test(
      words,
    )
  )
    return "read";
  const fill =
    /\b(?:fill(?: out| in)?|complete|prepare|draft|enter (?:my|the))\b/i.test(
      words,
    );
  if (
    /\b(?:don.t|do not|never|without|avoid|no|not|hold off|wait|stop|cancel)\b/i.test(
      words,
    )
  )
    return fill &&
      !/\b(?:don.t|do not|never|without|avoid|stop|cancel)\s+(?:fill|enter|complete)/i.test(
        words,
      )
      ? "fill"
      : "read";
  if (
    intent === "submit" &&
    /\b(?:submit|register|sign me up|send (?:it|the form|my response|(?:a |an )?(?:appointment |callback )?request)|request (?:a |an )?(?:callback|appointment)|ask .{0,24}to call|rsvp|apply)\b/i.test(
      words,
    )
  )
    return "submit";
  if (
    intent === "book" &&
    /\b(?:book|reserve|schedule|make (?:an? )?appointment)\b/i.test(words)
  )
    return "book";
  return fill ? "fill" : "read";
}
export async function requestWeb(
  text: string,
  context: Context,
  intent: Intent,
  search: string,
  signedText = text,
) {
  if (process.env.KUEBIKO_WEB_TASKS !== "1")
    return "The general browser worker isn’t online yet. I haven’t opened a page.";
  if (!config.notte.apiKey || process.env.NOTTE_PAUSED === "1")
    return "The live browser is unavailable.";
  if (secret.test(text) || noMoney.test(text))
    return "I can’t use secrets or make purchases. I haven’t opened a site.";
  if (!["read", "fill", "submit", "book"].includes(intent))
    return "What would you like me to do on the site?";
  const allowed = actionIntent(signedText, intent);
  if (!allowed) return webStatusFallback;
  intent = allowed;
  if (
    context.by !== "web" &&
    (context.by !== "photon" || !verifiedMailRequest(signedText, context))
  )
    return "Please ask from your paired phone or private chat.";
  text = text.replace(/(^|\s)(forms\.gle\/)/gi, "$1https://$2");
  const links = text.match(/https?:\/\/[^\s<>"“”]+/gi) || [];
  if (links.length > 1) return "Which single site should I use first?";
  const job: Job = {
    id: id("web"),
    by: context.by,
    started: Date.now(),
    goal: text,
    intent,
  };
  if (links.length) {
    const url = await normalize(links[0]!.replace(/[.,!;)]+$/, "")).catch(
      () => undefined,
    );
    if (!url)
      return "I need a public HTTPS page. Please send its public link without sign-in codes.";
    let trusted = false;
    try {
      trusted = Object.values(
        JSON.parse(process.env.KUEBIKO_SITES || "{}"),
      ).some(
        (value) => typeof value === "string" && new URL(value).href === url,
      );
    } catch {}
    const useContact =
      trusted &&
      (intent === "submit" || intent === "book") &&
      !/\b(?:without|do not|don.t|never) (?:use|share|include)\b/i.test(text);
    return start({ ...job, url, useContact });
  }
  if (
    !search ||
    search.length > 160 ||
    secret.test(search) ||
    search.includes("@")
  )
    return "Which organization or public website should I use?";
  const site = await discoverSite(search);
  const url = site && (await normalize(site.url).catch(() => undefined));
  if (!url)
    return "I couldn’t verify an official site. Which organization or public link should I try?";
  // A search hit is a proposal, never a source of authority to share data.

  if (current()?.status && active(current()!.status))
    return "Finish the current web task first.";
  const dir = path.join(root(), job.id);
  save(dir, "request.json", { ...job, url });
  const host = new URL(url).hostname;
  save(dir, "status.json", {
    status: "needs_input",
    host,
    events: 0,
    question: "site",
    detail: "I found " + host + ". Is this the right site? " + url,
    at: Date.now(),
  });
  save(root(), "current.json", {
    id: job.id,
    by: job.by,
    started: job.started,
  });
  return (
    "I found " +
    url +
    "\nIs that the right place? I haven’t shared anything with the site."
  );
}
export function controlWeb(text: string, context: Context) {
  return handleWebTurn(text, context, { start, secret, noMoney, timeout });
}
export async function reportProgress() {
  const job = current();
  if (!job) return;
  const { meta, dir } = job;
  let s = job.status;
  if (active(s) && Date.now() - meta.started > timeout) {
    save(dir, "stop", true);
    const uncertain = fs.existsSync(path.join(dir, "claimed"));
    s = {
      status: uncertain ? "uncertain" : "failed",
      detail: uncertain
        ? "I couldn’t verify the result. Check the site before trying again."
        : "Web task expired.",
      events: s.events,
      at: Date.now(),
    };
    save(dir, "status.json", s);
  }
  if (s.status === "running" || s.question === "site") return;
  if (!active(s)) {
    for (const name of fs.readdirSync(dir))
      if (name === "request.json" || name.startsWith("answer-"))
        fs.rmSync(path.join(dir, name), { force: true });
  }
  const key = meta.id + "-" + s.at;
  try {
    fs.writeFileSync(path.join(dir, "notice-" + s.at), "", {
      flag: "wx",
      mode: 0o600,
    });
  } catch {
    return;
  }
  if (meta.by === "photon") {
    const owner = pairing(read());
    const callbackOffer =
      s.callbackOffer && owner ? { ...s.callbackOffer, owner } : undefined;
    await sendPhoton(s.detail, key, {
      phoneOffer: s.phoneOffer,
      callbackOffer,
    });
  } else
    update((db) =>
      db.messages.push({
        id: key,
        at: now(),
        channel: "console",
        direction: "out",
        text: s.detail,
      }),
    );
}

// Only the private broker receives this function's argument. A model can
// request a preview, but has no tool that creates or consumes a grant.
export function startApprovedCallback(offer: CallbackOffer) {
  const db = read();
  const stored = db.messages.findLast(
    (m) => m.callbackOffer?.id === offer.id,
  )?.callbackOffer;
  if (
    process.env.KUEBIKO_WEB_TASKS !== "1" ||
    !config.notte.apiKey ||
    process.env.NOTTE_PAUSED === "1" ||
    !stored ||
    !stored.approvedBy ||
    !stored.closedAt ||
    stored.expiresAt <= Date.now() ||
    !stored.owner ||
    stored.owner !== pairing(db) ||
    stored.approvedBy !== offer.approvedBy
  )
    return "That request is no longer available. Nothing was sent.";
  let allowed = false;
  try {
    allowed = Object.values(JSON.parse(process.env.KUEBIKO_SITES || "{}")).some(
      (url) => typeof url === "string" && new URL(url).href === stored.url,
    );
  } catch {}
  if (!allowed) return "That site is no longer saved. I didn’t submit.";
  // A durable tombstone prevents re-launch, even on a process restart.
  try {
    fs.mkdirSync(root(), { recursive: true, mode: 0o700 });
    if (!/^[a-f0-9-]{36}$/.test(stored.id)) throw Error();
    fs.writeFileSync(path.join(root(), "consent-" + stored.id), "", {
      mode: 0o600,
      flag: "wx",
    });
  } catch {
    return "I couldn’t start this safely. Check the previous result before trying again.";
  }
  return start({
    id: id("web"),
    by: "photon",
    started: Date.now(),
    intent: "submit",
    goal: "Request one new patient callback.",
    useContact: true,
    url: stored.url,
    consent: stored,
  });
}

export function handleOfferText(text: string, context: Context) {
  const yes =
    /^(?:yes|yep|yeah|yup|sure|ok(?:ay)?|go ahead|please do|send it|sounds good|yes,? submit with sms consent|👍[🏻🏼🏽🏾🏿]?)(?:[, ]+please)?[.! ]*$/iu.test(
      text,
    );
  const no =
    /^(?:no|nope|no thanks|stop|cancel|never ?mind|don.t send it|👎[🏻🏼🏽🏾🏿]?)[.! ]*$/iu.test(
      text,
    );
  if (
    !(yes || no) ||
    context.by !== "photon" ||
    !verifiedMailRequest(text, context)
  )
    return;
  const result = update((db) => {
    const owner = pairing(db),
      sent = Date.parse(context.sentAt!);
    const thread = db.messages.filter((m) => m.channel === "photon");
    if (!owner || thread.at(-1)?.id !== context.photonId) return;
    const parent = thread.at(-2);
    if (
      !parent ||
      parent.direction !== "out" ||
      parent.failed ||
      parent.mocked !== false ||
      !parent.providerId ||
      !(sent >= Date.parse(parent.at)) ||
      (context.parentMessageId && context.parentMessageId !== parent.providerId)
    )
      return;
    if (parent.text === numberCheckQuestion)
      return {
        text: "For this test, use the 👍 reaction on the phone number message. Nothing else will happen.",
      };
    if (parent.callbackOffer) {
      const offer = takeOffer(db, parent, owner, context.photonId!, sent, yes);
      if (!offer)
        return {
          text: "That question has closed. I didn’t send another request.",
        };
      return yes
        ? { offer }
        : { text: "Okay, I’ll leave it there. Nothing sent." };
    }
    if (
      parent.phoneOffer &&
      parent.text === phoneQuestion &&
      !parent.phoneOffer.answeredAt &&
      sent - Date.parse(parent.at) < 3600000
    ) {
      parent.phoneOffer.answeredAt = now();
      return {
        text: yes
          ? "You can call " +
            parent.phoneOffer.number +
            ". I left SMS consent off."
          : "Okay, I’ll leave it there.",
      };
    }
  });
  return result?.offer ? startApprovedCallback(result.offer) : result?.text;
}
