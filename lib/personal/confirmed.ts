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
export function manualConfirmationStart(): number | undefined {
  try {
    const file = join(config.dataDir, "cal-confirmation.json");
    const saved = receipt.parse(JSON.parse(readFileSync(file, "utf8")));
    return Date.parse(saved.start);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw Error("Could not verify the saved confirmation.");
  }
}

function provider() {
  try {
    return z
      .object({
        alias: providerName,
        eventTypeId: z.number().int().positive(),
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
});

function summary(event: ReturnType<typeof provider>) {
  if (!event) return;
  const starts = new Set<number>();
  try {
    const manual = manualConfirmationStart();
    if (manual !== undefined) starts.add(manual);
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
        starts.add(claim.start);
    }
  } catch {
    // Keep a valid standalone receipt even if the ledger cannot be read.
  }
  if (!starts.size) return;
  const sorted = [...starts].sort((a, b) => a - b);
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
