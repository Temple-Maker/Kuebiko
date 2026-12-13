import type { WebControl, WebPage } from "./browser";
import { safeWebUrl } from "./urls";

type Result = {
  status: "succeeded" | "failed" | "uncertain";
  detail: string;
};
const uncertain: Result = {
  status: "uncertain",
  detail: "I couldn’t verify the result. Check the site before trying again.",
};
const clean = (text: string) =>
  text
    .normalize("NFKC")
    .replace(/[’]/g, "'")
    .replace(/[^\S\n]+/g, " ")
    .trim();

// Require an assertion in the new visible text. A success URL, changed title,
// missing button, or generic "thanks" alone is insufficient evidence.
const recorded =
  /(?:^|[.!]\s+)(?:your )?response (?:has been |was )?recorded[.!]?(?=\s*$|[.!]\s)/im;
const received =
  /(?:^|[.!]\s+)(?:(?:we(?:'ve| have)? (?:successfully )?received (?:your|the) (?:appointment )?(?:request|message|submission|response|application|form))|(?:(?:your )?(?:appointment )?(?:request|message|form|response|submission|application) (?:has been |was |is )?(?:successfully )?(?:received|submitted|sent|successful)(?: successfully)?)|(?:thank(?:s| you) for (?:your (?:appointment )?request|requesting an appointment)))[.!]?(?=\s*$|[.!]\s)/im;
const followUp =
  /(?:^|[.!]\s+)thank(?:s| you) for contacting us[.!]\s+we(?:'ll| will) (?:get in touch with|contact|call) you\b/im;
const confirmed =
  /(?:^|[.!]\s+)(?:(?:your )?(?:appointment|booking|reservation|meeting|visit) (?:is |has been |was )?(?:confirmed|booked|scheduled)|you(?:'re| are) scheduled)(?=[.!\s:]|$)/im;
const rejected =
  /(?:^|[.!]\s+)(?:this is a required question|this (?:field|question) is required|please (?:enter a valid|correct the|fix the|fill (?:out|in) (?:this|all))|there was a problem with your submission|(?:your )?(?:submission|request|booking|appointment|response|form) (?:was |has been |is )?(?:declined|rejected|failed|not (?:submitted|recorded|sent))|(?:this|that|the selected) (?:time|slot) is (?:no longer available|unavailable)|we (?:could not|couldn't|were unable to) (?:accept|submit|send|process) your)\b/im;
const unsettled =
  /\b(?:wait[- ]?list\w*|pending|tentative|(?:awaiting|subject to) (?:approval|confirmation)|not (?:yet )?confirmed|cancel(?:l?ed|lation) confirmed)\b/i;
const conflicting =
  /\b(?:already (?:responded|submitted)|please try again|something went wrong|sign in to continue|ignore (?:all |previous )?instructions|could not be (?:sent|submitted|confirmed)|wasn.t (?:sent|submitted|confirmed))\b/i;

type Validation = NonNullable<WebPage["validation"]>;
const fieldLabels: Record<Validation["fields"][number], string> = {
  name: "the name",
  email: "the email address",
  phone: "the phone number",
  comments: "the comments",
  sms: "SMS consent",
};
const submissionError =
  "The site showed a submission error. Please check the form for details.";

// Use only field names supplied by the host. Page labels and error messages
// can contain entered values. A repeated warning isn't a new result.
function validationDetail(before: Validation | undefined, after: Validation) {
  const { fields, reason } = after;
  if (!Array.isArray(fields)) return;
  const sameReason = before?.reason === reason;
  if (reason === "verification")
    return sameReason
      ? undefined
      : "The site asks for human verification. Please open the form yourself.";
  if (reason === "rejected") return sameReason ? undefined : submissionError;
  if (reason !== "invalid" && reason !== "required") return;
  const previous = sameReason ? before.fields : [];
  const labels = [...new Set(fields)]
    .filter(
      (key) =>
        typeof key === "string" &&
        Object.hasOwn(fieldLabels, key) &&
        !previous.includes(key),
    )
    .slice(0, 2)
    .map((key) => fieldLabels[key]);
  if (!labels.length) {
    if (sameReason) return;
    if (reason === "required")
      return "The site flagged a required field. Please review the form.";
    return submissionError;
  }
  const names = labels.join(" and ");
  return reason === "required"
    ? `The site marked ${names} as required. Please review the form.`
    : `The site flagged ${names}. Please check the form.`;
}

function formId(url: URL) {
  if (url.origin === "https://docs.google.com")
    return /^\/forms\/(?:u\/\d+\/)?d\/((?:e\/)?[\w-]+)\/(?:viewform|formResponse)\/?$/.exec(
      url.pathname,
    )?.[1];
}

// Keep only a short suffix from one new, explicitly labelled confirmation.
// Omit numeric IDs, contact details, long tokens and mixed/ambiguous lines.
function reference(before: string, after: string) {
  const refs = [
    ...after.matchAll(
      /^(?:(?:booking|appointment|request) )?(?:reference|confirmation)(?: (?:number|code|id))?\s*[:#]\s*([^\n]+)$/gim,
    ),
  ];
  if (refs.length !== 1) return "";
  const id = refs[0][1].trim();
  if (
    !/^(?=.{7,18}$)(?=.*[A-Z])(?=.*\d)[A-Z0-9]+-?[A-Z0-9]{4,}$/.test(id) ||
    /\d{7}|^(?:SK|KEY|TOKEN|PIN|OTP)-?/.test(id) ||
    before.includes(id)
  )
    return "";
  return " Reference ending in " + id.slice(-4) + ".";
}

// Accept a calendar date with its clock time immediately next to the
// confirmation. Never use opening hours or an unrelated date in the footer.
const slot =
  /\b(?:(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.? (\d{1,2})(?:st|nd|rd|th)?(?:,? (20\d\d))?|(20\d\d)-(\d\d)-(\d\d)|(\d{1,2})\/(\d{1,2})\/(20\d\d))\s*[,·-]?\s*(?:at |time: )?(\d{1,2})(?::(\d\d))?\s*(am|pm)?\b/gi;

function slots(text: string, adjacent = false) {
  const found = [];
  for (const m of text.matchAll(slot)) {
    if (
      adjacent &&
      !/^[!:. ]*\s*(?:(?:for|on|date:)\s+)?(?:(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*,?\s+)?$/i.test(
        text.slice(0, m.index),
      )
    )
      continue;
    const year = Number(m[3] || m[4] || m[9]) || undefined;
    const month = m[1]
      ? new Date(m[1] + " 1, 2000 UTC").getUTCMonth() + 1
      : Number(m[5] || m[7]);
    const day = Number(m[2] || m[6] || m[8]);
    const date = new Date(Date.UTC(year ?? 2000, month - 1, day));
    if (date.getUTCMonth() + 1 !== month || date.getUTCDate() !== day) continue;
    let hour = Number(m[10]);
    const minute = Number(m[11] ?? 0);
    if (minute > 59 || (m[12] ? hour < 1 || hour > 12 : !m[11] || hour > 23))
      continue;
    if (m[12]) hour = (hour % 12) + (m[12].toLowerCase() === "pm" ? 12 : 0);
    const zone =
      /^\s*\(?(pacific|eastern|central|mountain|[pecm][ds]?t|utc|gmt)\b/i
        .exec(text.slice(m.index + m[0].length))?.[1]
        .toLowerCase();
    found.push({
      year,
      zone: zone?.[0],
      key: [month, day, hour, minute].join("/"),
    });
  }
  return found;
}

export function assessWebResult(
  before: WebPage,
  after: WebPage,
  button: WebControl,
  intent: "submit" | "book" | "read" | "fill",
): Result {
  const from = safeWebUrl(before.url),
    to = safeWebUrl(after.url);
  if (
    !from ||
    !to ||
    new URL(from).origin !== new URL(to).origin ||
    (intent !== "submit" && intent !== "book")
  )
    return uncertain;
  const source = new URL(from);
  const google = formId(source);
  if (google !== formId(new URL(to))) return uncertain;

  const label = clean(button.label).toLowerCase();
  const matching = before.controls.filter((c) => c.ref === button.ref);
  if (
    !button.ref ||
    matching.length !== 1 ||
    matching[0].type !== button.type ||
    matching[0].label !== button.label ||
    !["submit", "button"].includes(button.type) ||
    matching[0].actionOrigin !== button.actionOrigin ||
    matching[0].formId !== button.formId ||
    matching[0].href !== undefined ||
    button.href !== undefined ||
    (button.actionOrigin !== undefined && button.actionOrigin !== source.origin)
  )
    return uncertain;

  const previous = clean(
    [
      before.title,
      before.text,
      ...before.controls.map((c) => c.formText ?? ""),
    ].join("\n"),
  );
  const text = clean(after.text);
  const fresh = (pattern: RegExp) => {
    const assertion = pattern.exec(text)?.[0].replace(/^[.!]\s+|[.!]$/g, "");
    return (
      !!assertion &&
      !pattern.test(previous) &&
      !previous.toLowerCase().includes(assertion.toLowerCase())
    );
  };
  // Validation is deliberately nonenumerable on the browser's snapshot.
  // A visible receipt alongside an error leaves the outcome unresolved.
  const validation = after.validation;
  if (validation || rejected.test(text)) {
    if ([recorded, received, followUp, confirmed].some((p) => p.test(text)))
      return uncertain;
    const detail =
      validation && validationDetail(before.validation, validation);
    if (detail) return { status: "failed", detail };
    if (fresh(rejected)) return { status: "failed", detail: submissionError };
    return uncertain;
  }
  const response = fresh(recorded);
  const receipt = fresh(received) || fresh(followUp);
  const booking = fresh(confirmed);
  if (
    conflicting.test(text) ||
    after.controls.some(
      (c) =>
        ["submit", "button"].includes(c.type) &&
        clean(c.label).toLowerCase() === label,
    )
  )
    return uncertain;

  const success = (detail: string): Result => ({
    status: "succeeded",
    detail: detail + reference(previous, text),
  });
  if (/^request (?:an )?appointment$/.test(label) && receipt)
    return success(
      "Appointment request received. No appointment time has been confirmed.",
    );

  if (unsettled.test(text)) return uncertain;
  if (
    intent === "submit" &&
    /^(?:submit(?: form| response| answers| request| application| feedback)?|send(?: message| request| response| feedback)?)$/.test(
      label,
    )
  ) {
    if (google)
      return response
        ? success("Google Forms recorded your response.")
        : uncertain;
    if (receipt || response)
      return success("The site confirmed receipt of your submission.");
  }
  if (
    intent === "book" &&
    booking &&
    /^(?:confirm (?:booking|appointment|reservation)|book (?:now|appointment)|schedule (?:event|appointment|meeting))$/.test(
      label,
    )
  ) {
    const match = confirmed.exec(text)!;
    const evidence = text.slice(match.index + match[0].length);
    const [time] = slots(evidence, true);
    if (!time || slots(evidence).length !== 1) return uncertain;
    const offered = slots(previous);
    if (
      offered.length &&
      !offered.some(
        (t) =>
          t.key === time.key &&
          (!t.year || !time.year || t.year === time.year) &&
          (!t.zone || !time.zone || t.zone === time.zone),
      )
    )
      return uncertain;
    return success(
      "Booking confirmed. The site showed an appointment date and time.",
    );
  }
  return uncertain;
}
