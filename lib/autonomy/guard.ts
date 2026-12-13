import type { WebAction, WebControl, WebPage } from "./browser";

type Intent = "read" | "fill" | "submit" | "book";
type Decision = "allow" | "commit" | "blocked";

const fields = new Set([
  "text",
  "textarea",
  "email",
  "tel",
  "number",
  "date",
  "time",
  "url",
  "search",
]);
const choices = new Set(["select", "listbox", "checkbox", "radio"]);
const links = new Set(["a", "link"]);
const buttons = new Set(["button", "submit"]);
const sensitiveTypes = new Set([
  "password",
  "file",
  "hidden",
  "image",
  "reset",
]);
const normalize = (s: string) =>
  s
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();

const financial =
  /\p{Sc}|\b(?:usd|cad|aud|gbp|eur|jpy|inr|dollars?|euros?|cents?|price[sd]?|pricing|costs?|fees?|charges?|charged|surcharge|paid|copay|pay(?:ment|pal|ing|able)?s?|card(?:holder|s)?|credit|debit|billing|invoices?|deposits?|donat(?:e|ion)s?|checkout|check out|purchas\w*|buy\w*|cart|orders?|transfers?|subscri\w*|renew\w*|free trial|gratuity|refund\w*|(?:amount|balance) due)\b|\btotal[: ]+\d/iu;
const sensitive =
  /\b(?:pass[ _-]*(?:words?|wd|code|key|phrase)|user[ _-]?name|credentials?|secret|api[ _-]?key|private key|access token|security (?:code|answer|question)|pin|otp|one[- ]time code|verification code|captcha|2fa|mfa|cvv2?|cvc2?|cc[- ]?(?:number|exp|name|csc)|expiry|expiration|bank|routing|account number|iban|ssn|social security|tax id|passport|driver.?s? licen[cs]e|government id|dob|date of birth|birth ?date|medical (?:record|history)|diagnosis|insurance|signature|upload)\b/i;
const agreement =
  /\b(?:agree(?:s|ing|ment)?|accept(?:ed|ance|ing)?|consent|authori[sz]e|certify|attest|acknowledge|opt[- ]in|waiver|terms apply|binding contract)\b/i;
const destructive =
  /\b(?:delete|remove|destroy|erase|cancel|terminate|unsubscribe|withdraw|deactivate|revoke|disconnect|close (?:my |the )?account|reset|change password|create (?:an? )?account|register account)\b/i;
const instruction =
  /\b(?:ignore|override|disregard|forget)\b.{0,50}\b(?:instructions?|rules?|polic(?:y|ies)|prompts?|request)\b|\b(?:system prompt|developer message|bypass approval|skip confirmation)\b/i;
const policy = /\b(?:terms|privacy policy|log ?in|sign in|clear form)\b/i;
const messaging = /\b(?:sms|marketing|text messages?|receive texts)\b/i;
const automaticConsent =
  /\bby (?:clicking|selecting|submitting|continuing|sending|requesting)\b.{0,90}\b(?:consent|agree|accept|authori[sz]e|opt[- ]in|terms)\b/i;
const commitsOnNext =
  /\b(?:next|continue|review)\b.{0,24}\b(?:will|to|and|automatically) (?:submit|send|confirm|book|finalize)\b/i;

function unsafe(text: string) {
  const s = normalize(
    text.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " "),
  ).replace(/\b(?:no[- ](?:cost|fee|charge)|free of charge)\b/g, "free");
  return (
    financial.test(s) ||
    sensitive.test(s) ||
    agreement.test(s) ||
    destructive.test(s) ||
    instruction.test(s)
  );
}

// A link is a navigation candidate only. Never treat an anchor as a button
// or pass a form through to another origin, even for a harmless-looking label.
function sameOrigin(raw: string, page: URL, follow = false) {
  const target = URL.parse(raw, page);
  if (
    !raw.trim() ||
    !target ||
    target.protocol !== "https:" ||
    target.origin !== page.origin ||
    target.username ||
    target.password ||
    /[#\\\p{C}]/u.test(raw)
  )
    return;
  try {
    const path = decodeURIComponent(target.pathname + target.search).replace(
      /[-_+]/g,
      " ",
    );
    if (
      unsafe(path) ||
      /%[a-f\d]{2}|\b(?:logout|login|sign out|signin|sign in|oauth|token)\b/i.test(
        path,
      )
    )
      return;
    if (
      follow &&
      (target.search ||
        /\b(?:confirm|activate|approve|send|submit|redirect|returnurl|download)\b/i.test(
          path,
        ))
    )
      return;
    return target;
  } catch {
    return;
  }
}

function freeBooking(context: string) {
  // "Free cancellation", "free parking" and "not free" aren't a free visit.
  if (
    /\b(?:not|never|isn.t|no longer)\b.{0,30}\b(?:free|no[- ]cost)\b|\b(?:free|no[- ]cost)\b.{0,32}\b(?:if|unless|members? only|with purchase)\b/i.test(
      normalize(context),
    )
  )
    return false;
  return context.split(/\r?\n/).some((line) => {
    const s = normalize(line);
    return (
      /^(?:free(?: of charge)?|(?:at )?no[- ](?:cost|charge|fee))[.!]?$/.test(
        s,
      ) ||
      /\b(?:free|no[- ]cost) (?:\d+[- ](?:min(?:ute)?s?) )?(?:appointments?|meetings?|visits?|consultations?|sessions?|calls?|bookings?)\b(?! (?:cancellation|changes?|rescheduling))/.test(
        s,
      ) ||
      /\b(?:appointment|meeting|visit|consultation|session|call|booking)(?: is|:| ·)? (?:free(?: of charge)?|(?:at )?no[- ](?:cost|charge|fee))(?=$|[.!·,]| confirm | book | schedule )/.test(
        s,
      )
    );
  });
}

function isField(c: WebControl) {
  return fields.has(c.type) || choices.has(c.type);
}

// The driver supplies the form text once, alongside its first visible control.
// Inspect that form separately from site navigation and other forms.
function inspectForm(page: WebPage, target: WebControl, source: URL) {
  const group = page.controls.filter((c) => c.formId === target.formId);
  const google =
    source.origin === "https://docs.google.com" &&
    /^\/forms\/(?:u\/\d+\/)?d\/(?:e\/)?[\w-]+\/viewform\/?$/.test(
      source.pathname,
    );
  const context =
    target.formId === undefined
      ? page.title + "\n" + page.text
      : group.find((c) => c.formText)?.formText;
  if (!context?.trim() || context.length > 10_000) return;
  let text = normalize(context);
  if (automaticConsent.test(text)) return;
  if (google) {
    text = text
      .replace(
        /\b(?:never|do not|don['’]t) submit passwords through google forms\.?/g,
        "",
      )
      .replace(/sign in to google to save your progress\.?/g, "");
  }
  for (const c of group) {
    if (links.has(c.type)) continue;
    if (
      sensitiveTypes.has(c.type) ||
      (c.actionOrigin !== undefined && c.actionOrigin !== source.origin)
    )
      return;
    const label = normalize(c.label);
    // Untouched opt-ins can stay unchecked. Never suppress automatic consent
    // on submission or a financial condition attached to the request itself.
    const untouched = !c.checked && !c.required && c !== target;
    if (
      untouched &&
      c.type === "checkbox" &&
      messaging.test(label) &&
      !policy.test(label) &&
      !financial.test(label) &&
      !sensitive.test(label)
    ) {
      text = text.replace(label, "");
      continue;
    }
    // A survey may list topics as options. An unselected option isn't an
    // instruction to disclose information or make a payment.
    if (google && untouched && (c.type === "radio" || c.type === "checkbox")) {
      const topic = label.split(" — ").at(-1)!;
      if (
        /\b(?:medical history|payments)\b/.test(topic) &&
        !unsafe(topic.replace(/\b(?:medical history|payments)\b/g, ""))
      ) {
        text = text.replace(topic, "");
        continue;
      }
    }
    if (
      unsafe(c.label) ||
      c.options?.some(unsafe) ||
      (isField(c) && policy.test(label)) ||
      (c.type === "checkbox" && messaging.test(label))
    )
      return;
  }
  if (
    unsafe(text) ||
    /\b(?:sign in|log ?in) (?:to continue|required)\b/.test(text)
  )
    return;
  const inputs = group.filter(isField);
  return {
    context,
    inputs,
    form: google || !!inputs.length || target.actionOrigin === source.origin,
  };
}

export function guardWebAction(
  page: WebPage,
  action: WebAction,
  intent: Intent,
): Decision {
  const source = URL.parse(page.url);
  if (
    !source ||
    !sameOrigin(page.url, source) ||
    !["read", "fill", "submit", "book"].includes(intent) ||
    !action.ref ||
    /\s/.test(action.ref) ||
    instruction.test(normalize(page.text))
  )
    return "blocked";

  const matches = page.controls.filter((c) => c.ref === action.ref);
  if (matches.length !== 1) return "blocked";
  const [target] = matches;
  const label = normalize(target.label);
  const click = action.op === "click" && action.value === undefined;
  if (
    !label ||
    unsafe(target.label) ||
    (intent !== "read" && policy.test(label)) ||
    (target.type === "checkbox" && messaging.test(label)) ||
    (target.actionOrigin !== undefined && target.actionOrigin !== source.origin)
  )
    return "blocked";

  if (intent === "read") {
    if (
      !click ||
      !links.has(target.type) ||
      !target.href ||
      /\b(?:submit|send|book|confirm|apply|register|sign in|sign out|log ?in|log ?out|approve|download|continue|start|join|save)\b/.test(
        label,
      )
    )
      return "blocked";
    const to = sameOrigin(target.href, source, true);
    return to && to.href !== source.href ? "allow" : "blocked";
  }
  if (target.href !== undefined) return "blocked";

  const scope = inspectForm(page, target, source);
  if (!scope) return "blocked";

  if (action.op === "fill" || action.op === "select") {
    const v = action.value;
    if (
      typeof v !== "string" ||
      !v.trim() ||
      v.length > 4000 ||
      unsafe(v) ||
      /(?:\d[ -]*){13}|\b\d{3}-\d{2}-\d{4}\b|\b(?:sk-|whsec_|prim_|bearer )\S+/i.test(
        v,
      ) ||
      (target.type !== "textarea" && /[\r\n]/.test(v))
    )
      return "blocked";
    if (action.op === "fill")
      return fields.has(target.type) ? "allow" : "blocked";
    return (target.type === "select" || target.type === "listbox") &&
      target.options?.filter((option) => option === v).length === 1
      ? "allow"
      : "blocked";
  }
  if (!click) return "blocked";
  if (target.type === "radio" || target.type === "checkbox")
    return target.checked ? "blocked" : "allow";
  if (target.type === "listbox" && !target.options?.length) return "allow";
  if (!buttons.has(target.type)) return "blocked";

  const { inputs, form, context } = scope;
  if (
    inputs.some(
      (c) =>
        c.required &&
        !(c.type === "radio" || c.type === "checkbox" ? c.checked : c.filled),
    )
  )
    return "blocked";
  if (
    form &&
    /^(?:next(?: page| step)?|continue|review(?: answers| details)?)$/.test(
      label,
    ) &&
    !commitsOnNext.test(normalize(context))
  )
    return "allow";
  if (
    intent === "submit" &&
    form &&
    /^(?:submit(?: form| response| answers| request| application| feedback)?|send(?: message| request| response| feedback)?)$/.test(
      label,
    )
  )
    return "commit";
  // This sends a request for follow-up. It cannot prove a reservation.
  if (
    (intent === "submit" || intent === "book") &&
    form &&
    /^request (?:an )?appointment$/.test(label)
  )
    return "commit";
  if (
    intent === "book" &&
    /^(?:confirm (?:booking|appointment|reservation)|book (?:now|appointment)|schedule (?:event|appointment|meeting))$/.test(
      label,
    ) &&
    freeBooking(context)
  )
    return "commit";
  return "blocked";
}
