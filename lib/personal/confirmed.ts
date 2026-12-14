import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { config } from "../config";
import { read, type DB } from "../store";
import { instant, providerName, timeZone } from "./availability";

const uid = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const receipt = z.object({
  status: z.literal("accepted"),
  uid,
  start: instant.refine((s) => /(?:Z|\+00:00)$/.test(s)),
  length: z.literal(30),
  price: z.literal(0),
});
const stamp = new Intl.DateTimeFormat("en-US", {
  timeZone,
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});

// Keep the original claim key so earlier claims still block a repeat POST.
export function reservationSlot(eventTypeId: number, start: number) {
  return createHash("sha256")
    .update(JSON.stringify([eventTypeId, start]))
    .digest("hex");
}

// Missing is normal. An unreadable or malformed receipt must stop automatic
// booking rather than make a potentially occupied slot look safe to submit.
function manualReceipt() {
  try {
    const file = join(config.dataDir, "cal-confirmation.json");
    return receipt.parse(JSON.parse(readFileSync(file, "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw Error("Could not verify the saved confirmation.");
  }
}

export function manualConfirmationStart(): number | undefined {
  const saved = manualReceipt();
  if (saved) return Date.parse(saved.start);
}

function provider() {
  try {
    return z
      .object({
        alias: providerName,
        eventTypeId: z.number().int().positive(),
        attendeeEmail: z.email().max(254).optional(),
        free: z.literal(true).optional(),
      })
      .parse(JSON.parse(process.env.KUEBIKO_CAL_EVENT || "{}"));
  } catch {
    return;
  }
}

type Ledger = DB & { calReservations?: { claims?: unknown[] } };
const completed = z.object({
  uid,
  slot: z.string(),
  start: z.number().int().positive().max(8_640_000_000_000_000),
  length: z.number().int().positive().max(1440).optional(),
  confirmedAt: z.number().int().positive().optional(),
  attendeeHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});

export type SavedReservation = {
  id: string;
  alias: string;
  start: number;
  length?: number;
  confirmedAt?: number;
  label: string;
  attendeeEmail?: string;
};

// Rebuild a local receipt for display, export or email review. Never expose a
// raw provider UID in a public URL, a calendar, or an email. Earlier receipts
// don't all include a duration, so their files only include a start.
export function savedReservations(event = provider()): SavedReservation[] {
  if (!event) return [];
  const saved = new Map<number, SavedReservation>();
  function remember(
    start: number,
    uid: string,
    length?: number,
    confirmedAt?: number,
    attendeeHash?: string,
  ) {
    if (
      !event ||
      start % 60_000 ||
      !Number.isFinite(start) ||
      (confirmedAt !== undefined && confirmedAt > start)
    )
      return;
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          "Cal.com",
          event.eventTypeId,
          event.alias,
          start,
          uid,
          length,
          confirmedAt,
        ]),
      )
      .digest("base64url");
    const attendeeMatches =
      attendeeHash === undefined ||
      attendeeHash ===
        createHash("sha256")
          .update(JSON.stringify([event.attendeeEmail]))
          .digest("hex");
    saved.set(start, {
      id,
      start,
      length,
      confirmedAt,
      alias: event.alias,
      label: stamp.format(start),
      attendeeEmail:
        event.free && attendeeMatches ? event.attendeeEmail : undefined,
    });
  }
  try {
    const manual = manualReceipt();
    if (manual) remember(Date.parse(manual.start), manual.uid, manual.length);
  } catch {
    // Independent accepted claims can still be shown.
  }
  try {
    const db: Ledger = read();
    for (const entry of db.calReservations?.claims ?? []) {
      const claim = completed.safeParse(entry).data;
      if (
        claim &&
        claim.slot === reservationSlot(event.eventTypeId, claim.start)
      )
        remember(
          claim.start,
          claim.uid,
          claim.length,
          claim.confirmedAt,
          claim.attendeeHash,
        );
    }
  } catch {
    // Keep a valid standalone receipt even if the ledger cannot be read.
  }
  return [...saved.values()].sort((a, b) => a.start - b.start);
}

function summary(event: ReturnType<typeof provider>) {
  if (!event) return;
  const sorted = savedReservations(event).map((row) => row.start);
  if (!sorted.length) return;
  const now = Date.now();
  const upcoming = sorted.filter((t) => t >= now);
  const shown = upcoming.length ? upcoming.slice(0, 3) : sorted.slice(-1);
  return [
    `Previously confirmed with ${event.alias} (Pacific time)`,
    ...shown.map((t) => stamp.format(t)),
    "Check Cal.com for changes or cancellations.",
  ].join("\n");
}

export function confirmedSummary(): string | undefined {
  return summary(provider());
}

const questions = [
  /^(?:when|what time) (?:do i (?:meet(?: with)?|see)|am i (?:meeting(?: with)?|seeing)) (.+)$/i,
  /^(?:when|what time)(?: is|['’]s) (?:my|the)(?: next)? (?:meeting|appointment|booking|reservation|call) with (.+)$/i,
  /^(?:am i booked|do i have (?:a|an) (?:meeting|appointment|booking|reservation|call)) with (.+)$/i,
];

export function handleConfirmedText(text: string): string | undefined {
  const command = text
    .trim()
    .replace(/ +/g, " ")
    .replace(/[?.!]$/, "");
  const list =
    /^(?:(?:show|list)(?: me)? |what are )?my (?:cal(?:\.com)? )?(?:bookings|reservations)$/i.test(
      command,
    );
  const name = questions.map((q) => q.exec(command)?.[1]).find(Boolean);
  if (!list && !name) return;
  const event = provider();
  if (!event || (name && name.toLowerCase() !== event.alias.toLowerCase()))
    return;
  return (
    summary(event) ??
    `I couldn’t find a saved confirmation for ${event.alias}. Check Cal.com for the current schedule.`
  );
}
