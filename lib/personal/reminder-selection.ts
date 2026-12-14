import { reminderCancellationRequest } from "./request-language";

// A batch write requires explicit scope. The model can propose an operation
// but cannot choose unmentioned numbers, expand a title or drop exceptions.
export type Selection = "all" | "remaining" | "both" | "leave" | number[];

export function reminderSelection(text: string): Selection | undefined {
  if (text.length > 260 || /[\p{Cc}\p{Cf}]/u.test(text)) return;
  const message = reminderCancellationRequest(text)
    .trim()
    .toLowerCase()
    .replace(/[.!?]+$/, "")
    .replace(
      /(?:,? (?:please|thanks|thank you|too|as well|also|for me))+$/,
      "",
    );
  if (
    /^(?:none(?: of (?:those|them|these))?|neither|no thanks|never ?mind|nvm)$/.test(
      message,
    )
  )
    return "leave";
  const verb =
    /^(?:cancel|stop|delete|remove|clear|turn off|drop|end|scratch) /.exec(
      message,
    );
  const target = message.slice(verb?.[0].length ?? 0);
  if (
    verb &&
    /^(?:all (?:of )?(?:the |my |these |those )?reminders|every (?:one of my reminders|reminder)|(?:the |my )?reminders? all)$/.test(
      target,
    )
  )
    return "all";
  if (
    /^(?:all(?: (?:of )?(?:those|them|these))?|(?:the )?(?:rest|remainder|others|remaining ones|other ones)(?: of (?:those|them|these))?|(?:the )?remaining reminders|everything else)$/.test(
      target,
    )
  )
    return "remaining";
  if (
    /^(?:both(?: (?:of )?(?:them|those|these|reminders))?|(?:the )?other (?:two|2)(?: ones| reminders)?)$/.test(
      target,
    )
  )
    return "both";
  const numbers = target.replace(/^(?:the )?(?:numbers?|reminders?) /, "");
  if (
    !/^#?[1-9]\d{0,3}(?:(?:, ?(?:and )?| and | & )#?[1-9]\d{0,3})*$/.test(
      numbers,
    )
  )
    return;
  return [...new Set(numbers.match(/\d+/g)!.map(Number))];
}
