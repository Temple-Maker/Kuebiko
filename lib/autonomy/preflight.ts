import type { WebPage } from "./browser";

// Consent and credentials are decisions for the user. Even an affirmative
// chat reply cannot turn this pause into permission to tick a consent box.
export function pauseReason(page: WebPage): string | undefined {
  if (/sign-in required|sign in to (?:continue|access|complete|fill)|must be signed in/i.test(page.text))
    return "This page requires sign-in. Please sign in on the site yourself. I haven’t submitted anything.";
  for (const c of page.controls) {
    if (c.type !== "checkbox" || !c.required || c.checked) continue;
    if (/\b(?:sms|text messages?|marketing|receive texts)\b/i.test(c.label))
      return "The form marks SMS consent as required. I left it unchecked and stopped before submitting. Would you like me to find a phone number so you can call instead?";
  }
}
