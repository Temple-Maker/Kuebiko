import { requestAfterCourtesy } from "./request-language";

// Work on a parsing view only. Identity, evidence spans and timestamps always
// come from the unchanged signed message. Never skip arbitrary leading text:
// it may contain a condition, a quote, or someone else's instructions.
const opening =
  /^(?:also|please|pls|plz|u+h+|u+m+|er+m*|h+m+|like|so|(?:can|could|would|will) you|(?:(?:i(?:['’]m| am| was) )?(?:also )?(?:just )?wondering if you (?:can|could|would|will)))(?:[,.!…:—–]+ *| +)/i;

export function reminderOpening(raw: string): string {
  if (raw.length > 500 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return raw;
  let text = raw.trim();
  // Each pass consumes a complete opening constituent. Stop at the first
  // substantive word, preserving the activity and all timing clauses.
  for (;;) {
    const next = requestAfterCourtesy(text).replace(opening, "");
    if (next === text) return text;
    text = next;
  }
}

// Only apply to a time field, never to the user's activity. "About" in
// "call Jo about the report" is part of the reminder.
export function reminderTime(raw: string): string {
  return raw
    .trim()
    .replace(/ +/g, " ")
    .replace(
      /^(?:(in|after|every|each|for|at) *,? +)?(?:(?:like|u+h+|u+m+|er+m*|about|around|roughly|approximately) *,? +)+/i,
      (_, unit?: string) => (unit ? unit + " " : ""),
    );
}
