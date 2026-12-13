import { requestAfterCourtesy } from "./request-language";

// Recognize a standalone request to see a list before treating its words as
// the answer to a pending question. The caller still verifies the original
// signed inbound and reads only items visible to the current owner.
export function requestedList(
  raw: string,
): "My tasks" | "My reminders" | undefined {
  if (raw.length > 500 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return;
  const request = requestAfterCourtesy(raw)
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/ +/g, " ")
    .replace(/^(?:(?:hey|hi|hello),? +)?florence[,!:]? +/, "")
    .replace(/[.!?]+$/, "")
    .replace(
      /^(?:please,? )?(?:(?:could|would|can|will) you |i(?:'d like| want) you to )?(?:please,? )?/,
      "",
    )
    .replace(
      /,? (?:please|thanks|thank you|for me|right now|at the moment)$/,
      "",
    )
    .replace(/^(?:show|read|tell|give|list)(?: me)? (?:what |which )/, "what ")
    .replace(/^(?:can|could|may) i (?:see|get|have) /, "show ")
    .replace(/^(?:what's|what is) (?:currently )?on /, "show ")
    .replace(/^(?:show|list|read|give|tell)(?: me)? (?:all (?:of )?)?/, "")
    .replace(
      /^(?:what|which) (.+?) (?:do i have|i have|have i (?:got|set)|are there|are|did i set)(?: coming up| pending| scheduled| set| left| active)?$/,
      "$1",
    );
  const text = request
    .replace(/^(?:what(?:'s| is| are)|do i have any|have i got any|any) /, "")
    .replace(
      /^(?:my |the |a )?(?:list of )?(?:my )?(?:pending |current |active |upcoming |scheduled |open )?/,
      "",
    )
    .replace(/ (?:coming up|pending|left|scheduled|set|active)$/, "");
  if (
    /^(?:reminders|reminder list)$/.test(text) ||
    /^(?:what|which) (?:are you going to|will you|did i ask you to|have i asked you to) remind me (?:about|of)$/.test(
      request,
    )
  )
    return "My reminders";
  if (/^(?:tasks|task list|to[ -]?dos|to[ -]?do list)$/.test(text))
    return "My tasks";
}
