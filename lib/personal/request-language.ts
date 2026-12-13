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
