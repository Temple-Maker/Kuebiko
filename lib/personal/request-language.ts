// Social acknowledgments can precede an entirely new request. Remove only
// complete courtesy phrases on a parsing copy. Don't discard an arbitrary
// clause, timing, condition or negation. Never use this for approvals.
const courtesy =
  /^(?:thanks(?: so much)?|thank you(?: so much)?|much appreciated|appreciate it|ok(?:ay)?|all right|alright|great|cool|perfect|amazing|awesome|wonderful|excellent|nice|got it|sounds (?:good|great)|that(?:['’]s| is) (?:great|perfect|helpful)|(?:hi|hey|hello)(?: there)?|florence|by the way|btw)(?:[,.!…:—–]+ *| +)(?=\S)/i;

export function requestAfterCourtesy(raw: string) {
  if (raw.length > 500 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return raw;
  let text = raw.trim();
  while (courtesy.test(text)) text = text.replace(courtesy, "");
  return text;
}

// A change of mind can introduce an explicit cancellation. Restrict this
// parsing view to that purpose: "never mind" before a booking, an approval
// or a new schedule must never authorize the action that follows it.
const reconsideration =
  /^(?:actually|wait|oh|oops|on second thought|i(?:['’]ve)? changed my mind|never ?mind|nvm|you know what|please|(?:can|could|would|will) you)(?:[,.!…:—–]+ *| +)(?=\S)/i;

export function reminderCancellationRequest(raw: string) {
  if (raw.length > 500 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return raw;
  let text = requestAfterCourtesy(raw);
  while (reconsideration.test(text)) {
    text = requestAfterCourtesy(text.replace(reconsideration, ""));
  }
  return text;
}
