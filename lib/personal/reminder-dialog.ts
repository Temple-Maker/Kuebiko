// A question and its answer are derived from the same request. Only the
// missing detail may come from the reply. The caller verifies both messages
// and computes the deadline using the timestamp that supplied the time.
type Plan = { title: string; start: string; repeat: string; end: string };
type Question = {
  question: string;
  finish: (reply: string) => Plan | undefined;
};

const weekday = /(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday)/
  .source;
const day = `(?:today|tomorrow|(?:on )?${weekday})`;
const hour = /(?:0?[1-9]|1[0-2])(?::[0-5]\d)?/.source;
const clock = `(?:${hour} *[ap]\\.?m\\.?|noon|midnight|(?:00|1[3-9]|2[0-3]):[0-5]\\d)`;
const absolute = new RegExp(`^(?:(${day}) )?(at )?(${clock})$`, "i");
const timeFirst = new RegExp(`^(?:at )?(${clock}) (${day})$`, "i");
const timeOnly = new RegExp(`^(?:at )?(${clock})$`, "i");
const delay =
  /^(?:(?:in|after) )?(?:half (?:an )?hour|(?:[1-9]\d*|an?|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|sixty) *(?:minutes?|mins?|hours?|hrs?|days?|weeks?))$/i;
const either = new RegExp(
  `^(?:(${day}) )?(?:at )?(${clock}) or (?:at )?(${clock})$`,
  "i",
);
const unspecified = new RegExp(`^(?:(${day}) )?at (${hour})$`, "i");
const cadence = new RegExp(
  `^(daily|weekdays|(?:each|every) (?:day|weekday|${weekday}))(?: (until ${day}|for [1-9]\\d* (?:days?|weeks?|times?)))?$`,
  "i",
);

function singleTime(text: string) {
  if (delay.test(text)) return text;
  const date = absolute.exec(text);
  if (date) return date[1] && !date[2] ? `${date[1]} at ${date[3]}` : text;
  const reverse = timeFirst.exec(text);
  if (reverse) return `${reverse[2]} at ${reverse[1]}`;
}

function clean(raw: string) {
  if (
    !raw ||
    raw.length > 500 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp};`"“”<&>@]|https?:|www\./iu.test(raw)
  )
    return;
  return raw
    .trim()
    .replace(/[.?!]+$/, "")
    .replace(/,? (?:please|thanks|thank you)$/i, "")
    .trim();
}

// A free-text activity is the only open-ended answer. Don't treat another
// instruction, a reference to chat, or a second time as the activity.
function activity(text: string) {
  return (
    /\p{L}/u.test(text) &&
    !/[.!?,:]|\b(?:if|unless|instead|actually|maybe|not|never|no|nothing|yes|okay|ok|sure|thanks|or|and|then|also|ignore|forget|cancel|stop|change|edit|move|reschedule|remind|reminders?|repeat|send|submit|approve|delete|schedule|says?|said|told|that|this|it|something|whatever|same|above|earlier|you|me)\b|n['’]t\b/i.test(
      text,
    ) &&
    !/\b(?:in|at|by|before|after|when|later|next|today|tonight|tomorrow|morning|afternoon|evening|noon|midnight|am|pm|every|each|until|daily|hourly|weekly|monthly|weekdays?|weekends?|times?|minutes?|hours?|days?|weeks?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)\b|\d(?:am|pm)\b/i.test(
      text,
    )
  );
}

function taskReply(reply: string) {
  const title = reply.replace(/^to /i, "");
  if (
    !activity(title) ||
    /^(?:go ahead|book|email|text|pay|buy|purchase|order|add|complete|confirm|reply|forward|sign|authorize|remove|skip|disregard)\b/i.test(
      title,
    )
  )
    return;
  if (
    title === reply &&
    !/^(?:check|turn|take|call|pick|drop|bring|pack|feed|water|walk|return|read|stretch|leave|start|finish|get|do|go|wash|fold|put|clean|empty|lock|close|grab|charge|print|collect|review|sort)\b/i.test(
      title,
    )
  )
    return;
  return title;
}

const plan = (title: string, start: string, repeat = "", end = ""): Plan => ({
  title,
  start,
  repeat,
  end,
});

function ordinal(reply: string) {
  if (/^(?:the )?first(?: one)?$/i.test(reply)) return 0;
  if (/^(?:the )?second(?: one)?$/i.test(reply)) return 1;
}

// The first delay is still in the signed request. Offer just the two stated
// durations and never let a correction become part of the reminder title.
function correctedDelay(body: string): Question | undefined {
  const revision =
    /^(.+?)[.,!—] +(?:(?:actually|wait|sorry),? +(?:make (?:that|it) +)?|i meant +|make (?:that|it) +)(.+)$/i.exec(
      body,
    );
  if (!revision) return;
  const before = /^(in .+?) to (.+)$/i.exec(revision[1]);
  const after = /^to (.+) (in .+)$/i.exec(revision[1]);
  const title = before?.[2] ?? after?.[1];
  const original = before?.[1] ?? after?.[2];
  if (!title || !activity(title) || !original) return;
  const choices = [original, revision[2].replace(/ instead$/i, "")];
  const label = (s: string) => s.toLowerCase().replace(/^in /, "");
  const [a, b] = choices.map(label);
  if (!choices.every((v) => delay.test(v)) || a === b) return;
  return {
    question: `How long until I remind you to ${title}, ${a} or ${b}?`,
    finish(reply) {
      const index = ordinal(reply) ?? [a, b].indexOf(label(reply));
      if (index >= 0) return plan(title, choices[index]);
    },
  };
}

function pending(raw: string): Question | undefined {
  const text = clean(raw);
  if (!text) return;
  const request = text
    .replace(/^(?:(?:hey|hi),? )?(?:florence,? )?/i, "")
    .replace(
      /^(?:please,? )?(?:(?:could|would|can|will) you |i(?:['’]d like| want| need) (?:you )?to )?(?:please,? )?/i,
      "",
    );
  const match =
    /^(?:(?:remind|ping|nudge|notify|alert) me|give me a heads[ -]up|(?:set|give|create|send)(?: me)? an? reminder(?: for me)?) (.+)$/i.exec(
      request,
    );
  if (!match) return;
  const body = match[1].trim();
  const correction = correctedDelay(body);
  if (correction) return correction;
  // Never file “do that” as the task or borrow a title from another turn.
  const timing = body
    .replace(/^(?:to do|about) (?:that|this|it) /i, "")
    .replace(/ (?:to do|about) (?:that|this|it)$/i, "");
  const start = singleTime(timing);
  if (start) {
    return {
      question: `What should I remind you about ${timing}?`,
      finish(reply) {
        const title = taskReply(reply);
        if (title) return plan(title, start);
      },
    };
  }

  const after =
    /^(to|about) (.+?)(?: ((?:at|today|tomorrow|on|every|each|daily|weekdays|(?:mon|tues|wednes|thurs|fri|satur|sun)day)\b.*))?$/i.exec(
      body,
    );
  const before = after ? null : /^(.+?) to (.+)$/i.exec(body);
  if (!after && !before) return;
  const title = after ? after[2] : before![2];
  const when = after ? (after[3] ?? "") : before![1];
  if (!activity(title)) return;
  const about = (after?.[1].toLowerCase() ?? "to") + " " + title;
  if (!when)
    return {
      question: `When should I remind you ${about}?`,
      finish(reply) {
        const time = singleTime(reply);
        if (time) return plan(title, time);
      },
    };

  const repeat = cadence.exec(when);
  const date = new RegExp(`^${day}$`, "i").test(when);
  if (repeat || date)
    return {
      question: `What time should I remind you ${about} ${when}?`,
      finish(reply) {
        const time = timeOnly.exec(reply)?.[1];
        if (time)
          return repeat
            ? plan(title, reply, repeat[1], repeat[2])
            : plan(title, `${when} at ${time}`);
      },
    };

  const choice = either.exec(when);
  const ambiguous = unspecified.exec(when);
  if (!choice && !ambiguous) return;
  const dateText = choice?.[1] ?? ambiguous?.[1] ?? "";
  const times = choice
    ? [choice[2], choice[3]]
    : [ambiguous![2] + " AM", ambiguous![2] + " PM"];
  const key = (s: string) =>
    s.toLowerCase().replace(/[. ]/g, "").replace(/^0/, "").replace(":00", "");
  if (key(times[0]) === key(times[1])) return;
  return {
    question: `Do you mean ${times[0]} or ${times[1]}${dateText ? " " + dateText : ""}?`,
    finish(reply) {
      const given = timeOnly.exec(reply)?.[1];
      let index = given
        ? times.findIndex((time) => key(time) === key(given))
        : (ordinal(reply) ?? -1);
      if (ambiguous && /^a\.?m$/i.test(reply)) index = 0;
      if (ambiguous && /^p\.?m$/i.test(reply)) index = 1;
      if (index >= 0)
        return plan(
          title,
          (dateText ? dateText + " " : "") + "at " + times[index],
        );
    },
  };
}

export function reminderQuestion(text: string): string | undefined {
  return pending(text)?.question;
}

export function reminderAnswer(
  request: string,
  question: string,
  answer: string,
): Plan | undefined {
  const current = pending(request);
  const reply = clean(answer);
  if (
    !current ||
    current.question !== question ||
    !reply ||
    answer.includes("?")
  )
    return;
  return current.finish(reply);
}
