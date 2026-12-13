import type { WebPage } from "./browser";

// The general planner cannot act on consent. A separate single-use permission
// is required for the verified callback form. Credentials stay with the user.
export function pauseReason(page: WebPage): string | undefined {
  if (
    /sign-in required|sign in to (?:continue|access|complete|fill)|must be signed in/i.test(
      page.text,
    )
  )
    return "This page requires sign-in. Please sign in on the site yourself. I haven’t submitted anything.";
  for (const c of page.controls) {
    if (c.type !== "checkbox" || !c.required || c.checked) continue;
    if (/\b(?:sms|text messages?|marketing|receive texts)\b/i.test(c.label))
      return phoneQuestion;
  }
}

export const phoneQuestion =
  "The form marks SMS consent as required. I left it unchecked and stopped before submitting. Would you like me to find a phone number so you can call instead?";
// A separate, webhook-only delivery check. A reply never grants permission
// to contact the office, even if another question is still pending.
export const numberCheckQuestion =
  "Phone number test only. Tap 👍 on this message for the clinic’s number. No SMS opt-in or form submission.";

// Only a clearly labelled public business number on the actual page.
// A fax, marketing short code or a contact's typed value is not a source.
export function publicPhone(page: WebPage) {
  const host = new URL(page.url).hostname;
  const matches = Array.from(
    page.text.matchAll(
      /^\s*(?:P|Phone|Telephone|Tel|Office)\s*:\s*(?:\+?1[ .-]?)?\(?(\d{3})\)?[ .-]+(\d{3})[ .-]+(\d{4})\s*$/gim,
    ),
  );
  const numbers = new Set(
    matches.map(([, a, b, c]) => "(" + a + ") " + b + "-" + c),
  );
  if (numbers.size !== 1) return;
  return { host, number: [...numbers][0] };
}
