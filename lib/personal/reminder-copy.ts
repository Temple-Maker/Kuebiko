// Generate the same receipt during a later edit, even across midnight or a
// DST change. Never use the reader's current date to reconstruct old text.
type Schedule = {
  text: string;
  due: number;
  createdAt: number;
  repeat?: { label: string; remaining?: number; until?: number };
};

const timeZone = "America/Los_Angeles";
const clock = new Intl.DateTimeFormat("en-US", {
  timeZone,
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
const date = new Intl.DateTimeFormat("en-US", {
  timeZone,
  weekday: "short",
  month: "short",
  day: "numeric",
});
const civil = new Intl.DateTimeFormat("en-CA", {
  timeZone,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});
function localDay(ms: number) {
  const parts = civil.formatToParts(ms);
  const field = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  return Date.UTC(field("year"), field("month") - 1, field("day"));
}

function when(ms: number, relativeTo?: number) {
  const instant = localDay(ms);
  const anchor = relativeTo === undefined ? undefined : localDay(relativeTo);
  const day =
    instant === anchor
      ? ""
      : anchor !== undefined && instant - anchor === 86_400_000
        ? "tomorrow "
        : date.format(ms) +
          (anchor === undefined ||
          new Date(instant).getUTCFullYear() ===
            new Date(anchor).getUTCFullYear()
            ? ""
            : ", " + new Date(instant).getUTCFullYear()) +
          " ";
  return day + "at " + clock.format(ms);
}

// Only change the voice of simple activities in the reply. The list and
// matching logic keep the original words, including any quoted material.
function activity(text: string) {
  const title = text.trim().replace(/[.!?]+$/, "");
  if (
    /["“”‘’]|\b(?:say|saying|write|text|tell|ask|email|quote|titled|called|named)\b/i.test(
      title,
    )
  )
    return title;
  return title.replace(/\bmy\b/gi, "your").replace(/\bmyself\b/gi, "yourself");
}

export function repeatLabel(label: string) {
  return label.replace(/^every (?:1|one) (minute|hour|day|week)$/i, "every $1")
    .replace(/^every ([2-9]|[1-9]\d+) (minute|hour|day|week)$/i, "every $1 $2s");
}

function cadence(r: Schedule, anchor?: number) {
  if (!r.repeat) return "";
  const { label, remaining, until } = r.repeat;
  const limit =
    remaining !== undefined
      ? anchor === undefined
        ? ", " + remaining + " left"
        : ", " + remaining + (remaining === 1 ? " time" : " times") + " total"
      : until !== undefined
        ? " until " + when(until, anchor).replace(/^at /, "")
        : "";
  return (
    repeatLabel(label) +
    limit
  );
}

export function reminderReceipt(r: Schedule) {
  const what = activity(r.text);
  const first = when(r.due, r.createdAt);
  const timing = r.repeat
    ? cadence(r, r.createdAt) + ", starting " + first
    : first;
  return "I’ll remind you to " + what + " " + timing + ".";
}

export function reminderTiming(r: Schedule) {
  const next = when(r.due);
  return r.repeat ? next + " · " + cadence(r) : next;
}

export function cancellationReceipt(text: string, repeating: boolean) {
  return (
    "I canceled the " +
    (repeating ? "repeating " : "") +
    "reminder to " +
    activity(text) +
    "."
  );
}

export function reminderAlert(text: string) {
  const title = activity(text);
  const ending = text.trim().match(/[.!?]+$/)?.[0] ?? ".";
  return "Time to " + title + ending;
}
