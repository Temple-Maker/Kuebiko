// Match the whole request. Never pull a search out of a quote, a medical
// history, or a request to see a particular person or practice.
const lead =
  /^(?:(?:hey |hi )?florence,? )?(?:please,? )?(?:(?:can|could|will|would) you |i(?: want| need| would like|['’]d like) (?:you )?to )?(?:please )?(?:help me (?:to )?)?/i;
const action =
  /^(?:find|look for|look up|search for|locate|recommend|book|schedule|arrange|set up|(?:make|get)(?= (?:me )?(?:an? )?appointment\b))(?: (?:for )?me)? /i;
const appointment =
  /^(?:(?:an? )?(?:appointment|visit|session)(?: for me)? )?(?:(?:with|at|for|to see) )?/i;
const provider =
  /^(?:an? |some )?(?:physical therapists?|(?:physical therapy|pt|p\.t\.?)(?: clinics?)?)(?: appointments?| sessions?)?(?: for me)?(?: (?:in|near|around) (.+?)(?: for me)?)?$/i;

// Only a candidate for the caller's public city allowlist. Don't infer a
// location, strip off extra instructions, or pass through private landmarks.
function cityCandidate(place: string) {
  const city = place
    .replace(/^(?:the )?(.+?) area(?=,|$)/i, "$1")
    .replace(/, */g, ", ");
  if (
    city.length > 72 ||
    !/^\p{L}+(?:[ -]\p{L}+){0,5}(?:, \p{L}+(?: \p{L}+){0,2})?$/u.test(city)
  )
    return;
  // Postal abbreviations include OR, IN and ME.
  const words = city
    .replace(/, (?:or|in|me)$/i, "")
    .replace(/ (?:OR|IN|ME)$/, "");
  if (
    /\b(?:the|my|our|me|here|home|house|work|office|location|pin|nearby|current|saved|address|street|road|avenue|drive|lane|apartment|dr|doctor|clinic|therapy|therapist|pt|pain|injury|insurance)\b/i.test(
      words,
    ) ||
    /\b(?:at|by|for|in|near|with|without|who|that|and|or|but|not|no|never|if|unless|only|instead|except|then|please|maybe|today|tomorrow|now|next|before|after)\b/i.test(
      words,
    ) ||
    / (?:st|rd|ave|blvd|ln)$/i.test(words)
  )
    return;
  return city;
}

export function physicalTherapyRequest(
  text: string,
): { city?: string } | undefined {
  if (text.length > 240 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return;
  const request = text
    .trim()
    .replace(/ +/g, " ")
    .replace(/(?:,? please)?[.!?]?$/i, "")
    .replace(lead, "");
  const verb = action.exec(request);
  if (!verb) return;
  const match = provider.exec(
    request.slice(verb[0].length).replace(appointment, ""),
  );
  if (!match) return;
  if (!match[1]) return {};
  const city = cityCandidate(match[1]);
  if (city) return { city };
}
