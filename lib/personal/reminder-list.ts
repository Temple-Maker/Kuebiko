import { requestAfterCourtesy } from "./request-language";

// Filter the whole reply before splitting it into sentences or excerpts.
// Every row can contain personal information from an earlier request.
export function isReminderListReply(text: string): boolean {
  return /^(?:Reminders\n|You have one reminder\.\n|Earlier reminders(?: \(last five\))?\n|Which reminder should I cancel\?\n|Reminder history · )/.test(
    text,
  );
}

function listQuestion(raw: string) {
  if (raw.length > 500 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(raw)) return "";
  return requestAfterCourtesy(raw)
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/ +/g, " ")
    .replace(/^(?:(?:hey|hi|hello),? +)?florence[,!:]? +/, "")
    .replace(
      /^i (?:forgot|can't remember|can't recall)[,.!?]? +(?=(?:what|which) )/,
      "",
    )
    .replace(/[.!?]+$/, "")
    .replace(
      /^(?:please,? )?(?:(?:could|would|can|will) you |i(?:'d like| want) you to )?(?:please,? )?/,
      "",
    )
    .replace(
      /,? (?:please|thanks|thank you|for me|right now|at the moment)$/,
      "",
    )
    .replace(
      /^(?:show|read|tell|give|list|remind)(?: me)? (?:what |which )/,
      "what ",
    )
    .replace(/^(?:can|could|may) i (?:see|get|have) /, "show ")
    .replace(/^(?:i'd like|i want|i need) to see /, "show ")
    .replace(/^(?:show|list|read|give|tell)(?: me)? /, "");
}

// History needs an explicit request. "The other ones" still needs a
// verified preceding list and can't open a standalone history.
export function requestedReminderHistory(raw: string) {
  const request = listQuestion(raw);
  const question = request
    .replace(/^(?:what|which)(?:'s| is| was| are| were)? /, "")
    .replace(/^(?:my |the |a )?(?:full |complete |entire )?list of /, "")
    .replace(
      /^(?:all (?:of )?|every )?(?:my |the )?(?:full |complete |entire )?/,
      "",
    );
  if (
    /^(?:reminder history|history of (?:all )?(?:my )?reminders|original (?:reminders|reminder list))$/.test(
      question,
    ) ||
    (/^what (?:was|were) /.test(request) &&
      /^(?:reminders|reminder list)$/.test(question)) ||
    /^reminders? (?:that )?i(?:'ve| have)? (?:(?:ever |originally |once )?had|(?:ever|originally) set|used to have)$/.test(
      question,
    ) ||
    /^reminders? did i (?:have|originally (?:have|set)|used? to have|ever set)$/.test(
      question,
    ) ||
    /^reminders,? including (?:the )?(?:cancell?ed|completed|past|sent)(?: and (?:completed|cancell?ed|sent))?(?: ones| reminders)?$/.test(
      question,
    )
  )
    return "all";
  if (/^(?:past|previous|old|former) reminders$/.test(question)) return "past";
  if (
    /^(?:cancell?ed reminders|reminders (?:did i cancel|(?:have i|i) cancell?ed))$/.test(
      question,
    )
  )
    return "canceled";
}

// Recognize a standalone request to see a list before treating its words as
// the answer to a pending question. The caller still verifies the original
// signed inbound and reads only items visible to the current owner.
export function requestedList(
  raw: string,
): "My tasks" | "My reminders" | undefined {
  const request = listQuestion(raw)
    .replace(/^(?:what's|what is) (?:currently )?on /, "")
    .replace(
      /^(?:what|which) (.+?) (?:do i have|i have|have i (?:got|set)|are there|are|did i set)(?: coming up| pending| scheduled| set| left| active)?$/,
      "$1",
    );
  const text = request
    .replace(/^(?:what(?:'s| is| are)|do i have any|have i got any|any) /, "")
    .replace(/^(?:my |the |a )?list of /, "")
    .replace(/^(?:all (?:of )?)?(?:my |the |a )?/, "")
    .replace(/^(?:pending|current|active|upcoming|scheduled|open) /, "")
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
