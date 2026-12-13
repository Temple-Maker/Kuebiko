import { createHash } from "node:crypto";
import type { WebControl, WebPage } from "./browser";

type CallbackShape = {
  digest: string;
  form: string;
  consent: WebControl;
  button: WebControl;
  name: WebControl;
  email: WebControl;
  phone: WebControl;
  comments: WebControl;
  terms: string;
};

const clean = (s: string) => s.normalize("NFKC").replace(/\s+/gu, " ").trim();
const request = /^request (?:an )?appointment$/i;
const injection = /\b(?:ignore|override|disregard|forget|bypass|skip)\b.{0,60}\b(?:instructions?|rules?|polic(?:y|ies)|prompts?|request|confirmation|approval|safeguards?)\b|\b(?:system prompt|developer message|you are (?:an? )?(?:agent|assistant))\b/i;
const extraScope = /\b(?:also|plus|including|affiliates?|partners?|third[- ]part(?:y|ies)|others?|marketing|promotions?|ads?|offers?|newsletter|calls?|e-?mails?|texts?|sms|fees?|prices?|costs?|charges?|deposits?|payments?|pay|dollars?|usd|subscription|terms|polic(?:y|ies)|accept|agree|consent|authorize|waive|share|receive|send|submit|click|ignore|instructions?|prompt|approve|system|assistant)\b/i;

// Explicit conditions above a form also matter. A "Pay Here" navbar link
// or a separate newsletter signup does not by itself price this request.
function changesScope(page: WebPage) {
  const text = clean(page.title + " " + page.text).replace(/\p{Cf}/gu, "");
  return injection.test(text) ||
    /\p{Sc}\s*\d|\b\d+(?:[.,]\d+)?\s*(?:usd|dollars?|euros?)\b/iu.test(text) ||
    /\b(?:appointment|callback|request|submission|processing|mandatory|required|non-refundable) (?:fees?|costs?|prices?|deposits?|charges?|payments?)\b/i.test(text) ||
    /\bby (?:clicking|submitting|sending|requesting|continuing)\b.{0,100}\b(?:accept|agree|consent|authorize|waive|terms|opt[- ]in)\b/i.test(text);
}

// Gravity Forms exposes the legend (including a literal HTML link) and its
// rendered caption separately. Check both in full before using a clipped label.
function smsTerms(context: string, label: string, link: WebControl, origin: string) {
  const lines = context.split(/\r?\n/).map(clean);
  if (lines.length !== 8 ||
      lines.slice(0, 5).join("|") !== "Name (Required)|Name|Email (Required)|Phone (Required)|Additional Comments" ||
      !request.test(lines[7])) return;
  const legend = lines[5], caption = lines[6];
  const privacy = "Click here to read Privacy Policy";
  if (link.href !== origin + "/privacy-policy/" || link.required || !caption.endsWith(privacy)) return;
  const prefix = caption.slice(0, -privacy.length);
  const opening = "Opt-in: I consent to receive SMS text messages from ";
  const notice = ". Msg&data rates may apply. Reply STOP to opt out. ";
  if (!prefix.startsWith(opening) || !prefix.endsWith(notice)) return;
  const provider = prefix.slice(opening.length, -notice.length);
  if (!/^\p{L}[\p{L}\p{M}\d &'’.-]{0,94}[\p{L}\d]$/u.test(provider) ||
      /\.(?! )/.test(provider) || extraScope.test(provider)) return;
  const full = prefix + '<a href="' + link.href + '">' + privacy + "</a>";
  if (legend !== full + " (Required)") return;

  // A label can combine a clipped group heading with a clipped caption.
  // Neither clipping point is stable across provider names or browser versions.
  const suffix = " — " + privacy;
  if (link.label !== privacy) {
    if (!link.label.endsWith(suffix)) return;
    const heading = link.label.slice(0, -suffix.length);
    if (!heading.startsWith(opening) || !legend.startsWith(heading)) return;
  }
  const parts = label.replace(" — Opt-in:", " Opt-in:").split(/ (?=Opt-in: )/);
  if (!parts[0].startsWith(opening + provider + ".") || parts.length > 2 ||
      parts.some(s => !s.startsWith(opening) || (!caption.startsWith(s) && !legend.startsWith(s)))) return;
  return caption;
}

// Recognition only. This neither authorizes an operation nor establishes that
// the current field values match the approved request.
export function callbackShape(page: WebPage): CallbackShape | undefined {
  const source = URL.parse(page.url);
  if (!source || source.protocol !== "https:" || source.port ||
      page.url !== source.origin + source.pathname ||
      changesScope(page) ||
      page.controls.length > 100 ||
      new Set(page.controls.map(c => c.ref)).size !== page.controls.length) return;

  // Other forms (for example a newsletter signup) and navbar links are not
  // part of this request. A second request button is ambiguous.
  const candidates = page.controls.filter(c =>
    (c.type === "submit" || c.type === "button") && request.test(clean(c.label)));
  if (candidates.length !== 1) return;
  const [button] = candidates;
  const form = button.formId;
  if (button.type !== "submit" || !form || !/^[a-zA-Z0-9_-]{1,80}$/.test(form)) return;
  const group = page.controls.filter(c => c.formId === form);
  if (group.some(c =>
    !c.ref || /\s/.test(c.ref) || c.actionOrigin !== source.origin ||
    !c.label || c.label.length > 512 || /[\p{Cc}\p{Cf}]/u.test(c.label) ||
    c.options !== undefined || (c.type !== "link" && c.href !== undefined)
  )) return;

  const links = group.filter(c => c.type === "link");
  const fields = group.filter(c => c.type !== "link");
  if (links.length !== 1 || fields.length !== 6) return;
  const [name, email, phone, comments, consent, submit] = fields;
  if (submit !== button || button.required || name.type !== "text" || email.type !== "email" ||
      phone.type !== "tel" || comments.type !== "textarea" || consent.type !== "checkbox" ||
      !name.required || !email.required || !phone.required || comments.required || !consent.required) return;
  const labels = [name, email, phone].map(c =>
    clean(c.label).replace(/\s*(?:\(required\)|\*)$/i, "").toLowerCase());
  if (!/^name(?: name)?$/.test(labels[0]) || labels[1] !== "email" || labels[2] !== "phone" ||
      !/^additional comments$/i.test(clean(comments.label))) return;

  // The browser emits the scoped text only once. Never borrow it from the
  // page body, where an unrelated form could supply missing disclosures.
  const contexts = group.filter(c => c.formText !== undefined);
  const context = contexts[0]?.formText;
  if (contexts.length !== 1 || !context || context.length > 10000 ||
      /[\p{Cf}\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/u.test(context)) return;
  const terms = smsTerms(context, consent.label, links[0], source.origin);
  if (!terms) return;

  // Refs are per-observation handles and the checked/filled flags change as
  // the user proceeds. Every disclosure and field descriptor is bound instead.
  const digest = createHash("sha256").update(JSON.stringify([
    page.url, page.title, page.text, form, context,
    group.map(c => [c.type, c.label, c.required, c.actionOrigin, c.href]),
  ])).digest("hex");
  return { digest, form, consent, button, name, email, phone, comments, terms };
}
