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

// Split on a *time*, not on the first preposition in “check in with Sam”
// or “check on the laundry”. Keep the entire suffix for schedule validation.
export const reminderWeekday =
  /(?:sun(?:day)?|mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs?(?:day)?)?|fri(?:day)?|sat(?:urday)?)/.source;
const date =
  /(?:(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?) \d{1,2}(?:st|nd|rd|th)?|\d{4}-\d{2}-\d{2})/.source;
const day = `(?:today|tomorrow|tonight|(?:on )?(?:(?:this|next) )?${reminderWeekday}|(?:on )?${date})`;
const clock =
  /(?:(?:at )?(?:noon|midnight|\d{1,2}:\d\d|\d{1,2} *[ap]\.?m\.?)|at \d{1,2})/.source;
const delay =
  /(?:in|after) (?:(?:like|about|around|roughly|approximately),? +)*(?:half (?:an )?hour|(?:\d+|[a-z]+) *(?:minutes?|mins?|hours?|hrs?|days?|weeks?))/.source;
const start = new RegExp(`\\b(?:${day}|${clock}|${delay})\\b`, "i");
const suffix = new RegExp(`^(.+?),? +((?:${day}|${clock}|${delay})\\b.*)$`, "i");

export function activityAndTime(raw: string) {
  const match = suffix.exec(raw);
  return match
    ? { title: match[1], start: match[2] }
    : { title: raw, start: "" };
}

// A second clock, delay, or unconsumed date must never silently become
// part of the reminder text. This check applies to planner proposals too.
export function timeInActivity(title: string) {
  return start.test(title) ||
    /\b(?:\d+ (?:minutes?|hours?|days?|weeks?) from now|(?:and|then|again) (?:in|at) \d+|remind me)\b/i.test(title);
}
