import { createHash } from "node:crypto";
import { config } from "../config";
import type { Context } from "../autonomy/state";
import { savedReservations } from "./confirmed";
import { bookingSelection, latestBooking } from "../mailbox/booking";

// The clinic stores UTC instants. Reject local times and dates that the JS
// parser silently rolls into the next month.
function utc(value: string) {
  if (typeof value !== "string" || !/^\d{4}-/.test(value)) return;
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return;
  const iso = date.toISOString();
  if (value === iso || value === iso.replace(".000Z", "Z")) return date;
}

function pacificLabel(date: Date) {
  const timeZone = "America/Los_Angeles";
  const day = date.toLocaleDateString("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  });
  const time = date.toLocaleTimeString("en-US", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
  });
  return `${day} at ${time} Pacific`.replace(/\s+/g, " ");
}

function currentEvent() {
  // Recheck the current scenario, one consumed approval and verified receipt
  // both when suggesting the download and when serving it.
  let run;
  try {
    run = latestBooking()?.run;
  } catch {
    return;
  }
  const receipt = run?.careReceipt;
  const slot = receipt?.slot;
  if (!run?.id || !receipt || !slot?.id) return;
  const start = utc(slot.start);
  const stamp = utc(receipt.at);
  if (
    !start ||
    !stamp ||
    start <= stamp ||
    start.getUTCSeconds() ||
    start.getUTCMilliseconds() ||
    pacificLabel(start) !== slot.label
  )
    return;

  // An opaque selector and stable calendar UID, never an access credential.
  const id = createHash("sha256")
    .update(
      JSON.stringify([
        run.scenario ?? 0,
        run.id,
        receipt.ref,
        receipt.at,
        slot.id,
        slot.start,
      ]),
    )
    .digest("base64url");
  return { id, start, stamp, label: slot.label };
}

export function handleCalendarText(
  text: string,
  ctx?: Context,
): string | undefined {
  const selection = bookingSelection(text, "export", ctx);
  if (!selection) return;
  if (selection.kind === "question") return selection.text;
  const event = selection.kind === "cal" ? selection.booking : currentEvent();
  if (!event)
    return "I couldn’t verify a current booking to export. Your calendar hasn’t changed.";
  const base = URL.parse(config.appUrl);
  if (
    !process.env.APP_TOKEN?.trim() ||
    !base ||
    !/^https?:$/.test(base.protocol)
  )
    return "Calendar export needs a protected Florence app link. Your calendar hasn’t changed.";
  const url = new URL("/api/calendar", base.origin);
  url.searchParams.set("event", event.id);
  if (selection.kind === "cal") {
    const booking = selection.booking;
    return `Your saved Cal.com appointment with ${booking.alias} starts ${booking.label}.${booking.length ? "" : " Only the start time was supplied."} Check the provider for changes. Open this .ics file in a browser signed in to Florence, then save or import it in your calendar.\n${url.href}`;
  }
  return `The test booking starts ${event.label}. Only the start time was supplied. Open this .ics file in a browser signed in to Florence, then save or import it in your calendar.\n${url.href}`;
}

const timestamp = (d: Date) =>
  d.toISOString().slice(0, 19).replace(/[-:]/g, "") + "Z";

export function calendarFile(id: string) {
  const cal = savedReservations().find((row) => row.id === id);
  const test = cal ? undefined : currentEvent();
  if (!cal && (!test || test.id !== id)) return;
  const start = cal ? new Date(cal.start) : test!.start;
  const stamp = cal ? new Date(cal.confirmedAt ?? Date.now()) : test!.stamp;
  // All values are fixed ASCII or generated locally. No user-supplied text,
  // invitations, reminders, or assumed end time.
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Kuebiko//Florence//EN",
    "BEGIN:VEVENT",
    `UID:${id}@kuebiko.example`,
    `DTSTAMP:${timestamp(stamp)}`,
    `DTSTART:${timestamp(start)}`,
    ...(cal?.length
      ? [`DTEND:${timestamp(new Date(cal.start + cal.length * 60000))}`]
      : []),
    cal
      ? "SUMMARY:Cal.com appointment"
      : "SUMMARY:Bright Steps test appointment",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ].join("\r\n");
}
