import { clinic } from "../accounts";
import type { DB } from "../store";
import type { CareRequest, VisitSlot } from "./types";

const services = {
  intake: "New patient intake",
  records: "Request records",
  book: "Book appointment",
};
export const serviceLabel = (kind: CareRequest["kind"]) => services[kind];

const timeZone = "America/Los_Angeles";
const calendar = new Intl.DateTimeFormat("en-US", {
  timeZone,
  year: "numeric",
  month: "numeric",
  day: "numeric",
});
const hour = new Intl.DateTimeFormat("en-US", {
  timeZone,
  hourCycle: "h23",
  hour: "numeric",
});
const dayLabel = new Intl.DateTimeFormat("en-US", {
  timeZone,
  weekday: "short",
  month: "short",
  day: "numeric",
});

export function availableSlots(db: DB, now = new Date()): VisitSlot[] {
  const taken = new Set(db.runs.map((r) => r.careReceipt?.slot?.start));
  const parts = calendar.formatToParts(now);
  const value = (type: string) =>
    Number(parts.find((p) => p.type === type)?.value);
  // UTC noon is on the same Pacific date, after both daylight-saving transitions.
  // Recompute its local hour for each day instead of assuming a fixed UTC offset.
  const day = new Date(
    Date.UTC(value("year"), value("month") - 1, value("day"), 12),
  );
  const slots: VisitSlot[] = [];
  for (let weekdays = 0; weekdays < 7; ) {
    day.setUTCDate(day.getUTCDate() + 1);
    if (day.getUTCDay() === 0 || day.getUTCDay() === 6) continue;
    weekdays++;
    const localHour = Number(hour.format(day));
    for (const [h, time] of [
      [9, "9:30 AM"],
      [14, "2:30 PM"],
    ] as const) {
      const start = new Date(day);
      start.setUTCHours(12 + h - localHour, 30);
      const iso = start.toISOString();
      if (!taken.has(iso))
        slots.push({
          id: day.toISOString().slice(0, 10) + (h < 12 ? "-am" : "-pm"),
          label: dayLabel.format(day) + " at " + time + " Pacific",
          start: iso,
        });
    }
  }
  return slots;
}

export function reviewLines(care: CareRequest): string[] {
  return [
    "Provider: " + clinic,
    "Service: " + serviceLabel(care.kind),
    "Child name: " + care.child,
    "Parent name: " + care.parent,
    // Keep the whole address readable. CDN email protection rewrites a raw
    // address into an extra link, which must fail the one-button review.
    "Email address: " + care.email.replace("@", " [at] "),
    "Notes: " + care.detail,
    ...(care.slot ? ["Appointment: " + care.slot.label] : []),
    "Fee: $0.00",
  ];
}

// Keep each note on one unambiguous review line. Escape punctuation at render time.
export const validNotes = (s: string) =>
  typeof s === "string" &&
  !!s.trim() &&
  s.length <= 180 &&
  !/[\p{C}\p{Zl}\p{Zp}@]|\$\s*\d/u.test(s);
