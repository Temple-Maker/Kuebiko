import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { config } from "../config";
import { update, type DB } from "../store";
import { manualConfirmationStart, reservationSlot } from "./confirmed";
import {
  calGet,
  calResponse,
  calSlots,
  calSlug,
  display,
  instant,
  providerName,
  timeZone,
} from "./availability";

type Context = { by: string; sentAt?: string; photonId?: string };
const ttl = 5 * 60_000;
const hash = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const settings = z.strictObject({
  alias: providerName,
  username: calSlug,
  slug: calSlug,
  eventTypeId: z.number().int().positive(),
  attendeeName: z
    .string()
    .regex(/^[\p{L}][\p{L}\p{M} .’'-]{0,99}$/u)
    .refine((s) => s.trim() === s),
  attendeeEmail: z.email().max(254),
  free: z.literal(true),
});
type Settings = z.infer<typeof settings>;
function configured() {
  const raw = process.env.KUEBIKO_CAL_EVENT;
  // Each of the seven fields is a scalar with no colons. Reject duplicate keys.
  if (!raw || raw.split(":").length !== 8) return;
  try {
    return settings.parse(JSON.parse(raw));
  } catch {
    return;
  }
}
const bookingLink = (s: Settings) => `https://cal.com/${s.username}/${s.slug}`;
const binding = (s: Settings | undefined) => hash(s, process.env.CAL_API_KEY);
const sourceTime = z.iso.datetime({ offset: true });
const location = z.union([
  z.strictObject({
    type: z.literal("integration"),
    integration: z.enum(["cal-video", "google-meet"]),
    credentialId: z.number().int().optional(),
  }),
  z.strictObject({
    type: z.literal("address"),
    public: z.literal(true),
    address: z
      .string()
      .regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} ,.#’'()-]{0,159}$/u)
      .refine((s) => !/\w\.\w|confirm reservation/i.test(s)),
  }),
]);
// Only a single public, fixed-length event with explicit zero pricing.
// Payment apps, add-ons and ambiguous metadata require the manual handoff.
const eventSchema = z.object({
  id: z.number().int().positive(),
  slug: calSlug,
  bookingUrl: z.string(),
  ownerId: z.number().int().positive(),
  users: z.tuple([z.object({ id: z.number(), username: calSlug })]),
  price: z.literal(0),
  currency: z.string().regex(/^[a-z]{3}$/i),
  metadata: z.strictObject({ apps: z.strictObject({}).optional() }),
  requiresPayment: z.literal(false).optional(),
  paymentRequired: z.literal(false).optional(),
  payment: z.null().optional(),
  addOns: z.array(z.never()).max(0).nullish(),
  lengthInMinutes: z.number().int().positive().max(1440),
  lengthInMinutesOptions: z.array(z.number()).max(0).nullish(),
  locations: z.tuple([location]),
  hidden: z.literal(false),
  bookingRequiresAuthentication: z.literal(false),
  requiresBookerEmailVerification: z.literal(false).optional(),
  confirmationPolicy: z.strictObject({ disabled: z.literal(true) }).nullish(),
  isInstantEvent: z.literal(false),
  recurrence: z.null(),
  seats: z.strictObject({ disabled: z.literal(true) }).nullish(),
  seatsPerTimeSlot: z.null().optional(),
  bookingFields: z.array(
    z.object({ field: z.string(), required: z.boolean().optional() }),
  ),
});
type Event = z.infer<typeof eventSchema>;

function matchesProvider(event: Event, s: Settings) {
  return (
    event.id === s.eventTypeId &&
    event.slug === s.slug &&
    event.ownerId === event.users[0].id &&
    event.users[0].username === s.username &&
    event.bookingUrl === bookingLink(s) &&
    event.bookingFields.every(
      (f) => !f.required || ["name", "email", "location"].includes(f.field),
    )
  );
}

export async function verifyFreeEvent(
  input: Settings | undefined = configured(),
) {
  const s = settings.parse(input);
  const response = await calGet(
    "event-types",
    {
      username: s.username,
      eventSlug: s.slug,
    },
    process.env.CAL_API_KEY,
  );
  const {
    data: [event],
  } = z
    .object({
      status: z.literal("success"),
      data: z.tuple([eventSchema]),
    })
    .parse(response);
  if (!matchesProvider(event, s)) throw Error("Event mismatch");
  return event;
}

type Draft = {
  owner: string;
  configHash: string;
  eventHash: string;
  when: number;
  source: string;
  promptHash: string;
  choices: number[];
  details: string;
  review?: { start: number; code: string };
};
type Claim = { slot: string; approval: string; start?: number; uid?: string };
type Ledger = DB & {
  calReservations?: {
    latest?: string;
    draft?: Draft;
    codes: string[];
    claims: Claim[];
  };
};

const commands =
  /^(?:reserve with|reserve option|confirm reservation|cancel reservation)\b/i;
const mismatch =
  "I couldn’t match that message to an active reservation draft. Check Cal.com before starting again.";
const uncertain =
  "I can’t verify the booking. Check your email and Cal.com before making another request. I won’t retry.";
const unpaired =
  "Use your paired phone for reservations. I couldn’t verify this request.";
const changed =
  "I couldn’t verify the same free event and time. I didn’t submit a booking. Check the calendar directly.";
const noConfig =
  "Direct reservations need a configured free event. Text “appointment providers” for booking links.";
const slotKey = (s: Settings, start: number) =>
  reservationSlot(s.eventTypeId, start);

// The signed Photon webhook writes the inbound record before invoking us.
// Bind each step to that record and the same pinned conversation. A later
// reservation message (including cancellation) supersedes any in-flight GET.
function identity(db: DB, text: string, ctx: Context) {
  const p = db.photonSpace;
  const { mock, projectId, apiKey, webhookSecret, spaceId } = config.photon;
  const line = process.env.PHOTON_SENDER_ID;
  if (
    ctx.by !== "photon" ||
    !ctx.photonId ||
    mock ||
    !apiKey ||
    !webhookSecret ||
    !projectId ||
    !p?.spaceId ||
    !p.personId ||
    !p.senderId ||
    (spaceId && spaceId !== p.spaceId) ||
    (line && line !== p.senderId) ||
    !sourceTime.safeParse(ctx.sentAt).success
  )
    return;
  const msg = db.messages.findLast(
    (m) => m.channel === "photon" && m.direction === "in",
  );
  if (
    !msg ||
    msg.mocked ||
    msg.failed ||
    msg.id !== ctx.photonId ||
    msg.text !== text
  )
    return;
  const received = Date.parse(msg.at);
  const sent = Date.parse(ctx.sentAt!);
  const now = Date.now();
  if (
    !(
      now - ttl <= sent &&
      sent <= received + 2_000 &&
      received <= now &&
      received >= now - ttl
    )
  )
    return;
  return {
    owner: hash(projectId, p.spaceId, p.personId, p.senderId),
    source: hash(msg.id),
    sent,
    received,
  };
}

function sawPrompt(db: DB, draft: Draft, sent: number, received: number) {
  const matches = db.messages.filter(
    (m) =>
      m.channel === "photon" &&
      m.direction === "out" &&
      m.replyTo &&
      hash(m.replyTo) === draft.source,
  );
  const m = matches[0];
  return (
    matches.length === 1 &&
    m.mocked === false &&
    !m.failed &&
    !!m.providerId &&
    hash(m.text) === draft.promptHash &&
    Date.parse(m.at) >= draft.when &&
    Date.parse(m.at) <= Math.min(sent, received)
  );
}

type Check = {
  owner: string;
  source: string;
  configHash: string;
  settings: Settings;
  preview?: number;
  approval?: { start: number; eventHash: string; expires: number };
};

function review(
  log: NonNullable<Ledger["calReservations"]>,
  draft: Draft,
  s: Settings,
  start: number,
  source: string,
) {
  const code = randomBytes(3).toString("hex");
  if (log.codes.includes(code)) return mismatch;
  log.codes.push(code);
  const prompt = [
    `Review a real booking with ${s.alias}`,
    bookingLink(s),
    `${display.format(start)} (${timeZone})`,
    draft.details,
    `Attendee ${s.attendeeName} <${s.attendeeEmail}>`,
    "Nothing has been booked. To send these details to Cal.com and the host, reply within 5 minutes.",
    `confirm reservation ${code}`,
    "Or reply “cancel reservation draft”.",
  ].join("\n");
  log.draft = {
    ...draft,
    source,
    when: Date.now(),
    promptHash: hash(prompt),
    review: { start, code },
  };
  return prompt;
}

function begin(
  db: Ledger,
  text: string,
  ctx: Context,
  preview?: number,
): string | Check {
  const who = identity(db, text, ctx);
  if (!who) return unpaired;
  const { owner, source, sent, received } = who;
  const log = (db.calReservations ??= { codes: [], claims: [] });
  if (log.latest === source) return mismatch;
  log.latest = source;
  if (log.draft && !(Date.now() < log.draft.when + ttl)) delete log.draft;
  const draft = log.draft;
  if (
    draft &&
    (draft.owner !== owner || sent < draft.when || received < draft.when)
  )
    return mismatch;
  if (/^cancel reservation(?: draft)?[.!]?$/i.test(text)) {
    if (!draft)
      return "No draft is open. Check Cal.com for any submitted booking.";
    delete log.draft;
    return "I cleared the reservation draft. Existing bookings are unchanged.";
  }
  const s = configured();
  if (!s) {
    delete log.draft;
    return noConfig;
  }
  const check = { owner, source, configHash: binding(s), settings: s };
  if (preview !== undefined) {
    delete log.draft;
    return { ...check, preview };
  }
  if (/^reserve with\b/i.test(text)) {
    if (text.toLowerCase() !== "reserve with " + s.alias.toLowerCase())
      return "I don’t have a direct reservation for that provider. Text “appointment providers” for booking links.";
    delete log.draft;
    return check;
  }
  if (!draft || draft.configHash !== check.configHash) {
    delete log.draft;
    return mismatch;
  }
  if (!sawPrompt(db, draft, sent, received)) return mismatch;
  const pick = /^reserve option ([1-3])$/i.exec(text);
  const start = pick && draft.choices[Number(pick[1]) - 1];
  if (start && start > Date.now() && !draft.review)
    return review(log, draft, s, start, source);
  if (
    !draft.review ||
    text.toLowerCase() !== "confirm reservation " + draft.review.code
  )
    return mismatch;
  // Consume the code before any async work. Even an interrupted check needs
  // a new preview and a fresh, explicit confirmation.
  delete log.draft;
  return {
    ...check,
    approval: {
      start: draft.review.start,
      eventHash: draft.eventHash,
      expires: draft.when + ttl,
    },
  };
}

function finishCheck(
  db: Ledger,
  check: Check,
  text: string,
  ctx: Context,
  event: Event,
  times: number[],
) {
  const log = db.calReservations;
  const { settings: s, approval } = check;
  const now = Date.now();
  if (
    !log ||
    log.latest !== check.source ||
    identity(db, text, ctx)?.owner !== check.owner ||
    binding(configured()) !== check.configHash
  )
    return mismatch;
  const claimed = new Set(log.claims.map((c) => c.slot));
  const manual = manualConfirmationStart();
  if (manual !== undefined) claimed.add(slotKey(s, manual));
  const available = times.filter(
    (t) => t > now && t % 60_000 === 0 && !claimed.has(slotKey(s, t)),
  );
  if (approval) {
    if (
      now >= approval.expires ||
      hash(event) !== approval.eventHash ||
      !available.includes(approval.start)
    )
      return changed + "\n" + bookingLink(s);
    // Atomic, durable claim BEFORE the single POST. Never delete on timeout,
    // process crash, rejection, or a mismatched response.
    log.claims.push({
      slot: slotKey(s, approval.start),
      approval: check.source,
      start: approval.start,
    });
    return;
  }
  const choices = available.slice(0, 3);
  if (!choices.length)
    return (
      "I have no times to offer for this event. Check Cal.com directly.\n" +
      bookingLink(s)
    );
  const where = event.locations[0];
  const label =
    where.type === "address"
      ? where.address
      : where.integration === "google-meet"
        ? "Google Meet"
        : "Cal Video";
  const details = `${event.lengthInMinutes} minutes · ${label} · Fee 0 ${event.currency.toUpperCase()}`;
  const prompt = [
    `${s.alias} openings (${timeZone})`,
    bookingLink(s),
    details,
    ...choices.map((t, i) => `${i + 1}. ${display.format(t)}`),
    "Nothing is held or booked. Reply “reserve option 1” to review the first time, or “cancel reservation draft”.",
  ].join("\n");
  const draft: Draft = {
    owner: check.owner,
    configHash: check.configHash,
    source: check.source,
    when: now,
    eventHash: hash(event),
    choices,
    details,
    promptHash: hash(prompt),
  };
  if (check.preview !== undefined) {
    const matches = available.filter((t) =>
      requestedTime(text, t, Date.parse(ctx.sentAt!)),
    );
    if (matches.length !== 1 || matches[0] !== check.preview)
      return clarify + "\n" + bookingLink(s);
    return review(log, draft, s, check.preview, check.source);
  }
  log.draft = draft;
  return prompt;
}

async function book(check: Check, event: Event) {
  const s = check.settings;
  const start = check.approval!.start;
  const where = event.locations[0];
  const attendee = { name: s.attendeeName, email: s.attendeeEmail, timeZone };
  const response = await fetch("https://api.cal.com/v2/bookings", {
    method: "POST",
    redirect: "error",
    credentials: "omit",
    cache: "no-store",
    signal: AbortSignal.timeout(8_000),
    headers: {
      "cal-api-version": "2026-02-25",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      eventTypeId: s.eventTypeId,
      start: new Date(start).toISOString(),
      attendee,
      location:
        where.type === "address"
          ? { type: "address" }
          : { type: "integration", integration: where.integration },
    }),
  });
  const uid = parseReservationSuccess(
    await calResponse(response),
    event,
    start,
    s,
  );
  if (!uid) return uncertain;
  return update((db: Ledger) => {
    const log = db.calReservations;
    const claim = log?.claims.find((c) => c.approval === check.source);
    if (
      !claim ||
      claim.slot !== slotKey(s, start) ||
      log?.claims.some((c) => c.uid === uid)
    )
      return uncertain;
    claim.uid = uid;
    return `Cal.com confirmed your booking with ${s.alias} for ${display.format(start)}. Reference ${uid}.`;
  });
}

export function parseReservationSuccess(
  raw: unknown,
  event: Event,
  at: string | number,
  s: Settings | undefined = configured(),
): string | undefined {
  if (
    !s ||
    !settings.safeParse(s).success ||
    !eventSchema.safeParse(event).success ||
    !matchesProvider(event, s)
  )
    return;
  if (typeof at === "string" && !instant.safeParse(at).success) return;
  const start = typeof at === "number" ? at : Date.parse(at);
  const where = event.locations[0];
  const parsed = z
    .object({
      status: z.literal("success"),
      data: z.object({
        uid: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
        status: z.literal("accepted"),
        eventType: z.object({
          id: z.literal(s.eventTypeId),
          slug: z.literal(s.slug),
        }),
        eventTypeId: z.literal(s.eventTypeId).optional(),
        hosts: z.tuple([
          z.object({
            id: z.literal(event.ownerId),
            username: z.literal(s.username),
          }),
        ]),
        attendees: z.tuple([
          z.object({
            name: z.literal(s.attendeeName),
            email: z.literal(s.attendeeEmail),
            timeZone: z.literal(timeZone),
          }),
        ]),
        guests: z.array(z.string()).max(0).optional(),
        start: sourceTime,
        end: sourceTime,
        duration: z.literal(event.lengthInMinutes),
        location: z.string(),
        price: z.literal(0).optional(),
        paymentRequired: z.literal(false).optional(),
        requiresPayment: z.literal(false).optional(),
        payment: z.null().optional(),
      }),
    })
    .safeParse(raw);
  if (!parsed.success) return;
  const { data } = parsed.data;
  const matchesLocation =
    where.type === "address"
      ? data.location === where.address
      : where.integration === "google-meet"
        ? /^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}$/.test(
            data.location,
          )
        : [
            `https://app.cal.com/video/${data.uid}`,
            `https://cal.com/video/${data.uid}`,
          ].includes(data.location);
  if (
    !matchesLocation ||
    Date.parse(data.start) !== start ||
    Date.parse(data.end) !== start + data.duration * 60_000
  )
    return;
  return data.uid;
}

async function runReservation(
  text: string,
  context: Context,
  preview?: number,
) {
  if (context.by !== "photon") return unpaired;
  let check: Check | undefined;
  let claimed = false;
  try {
    const action = update((db) => begin(db, text, context, preview));
    if (typeof action === "string") return action;
    check = action;
    const { settings: s } = action;
    // Scan all current times, since a newly available earlier time may have
    // pushed the approved slot beyond the first three. Recheck the fee last.
    const times = await calSlots(
      { eventTypeId: String(s.eventTypeId) },
      process.env.CAL_API_KEY,
    );
    const event = await verifyFreeEvent(s);
    const prompt = update((db) =>
      finishCheck(db, action, text, context, event, times),
    );
    if (prompt !== undefined) return prompt;
    claimed = true;
    return await book(action, event);
  } catch {
    if (claimed) return uncertain;
    return check ? changed + "\n" + bookingLink(check.settings) : mismatch;
  }
}

export async function handleReservationText(
  text: string,
  context: Context,
): Promise<string | undefined> {
  text = text.trim();
  if (!commands.test(text)) return;
  return runReservation(text, context);
}

const clarify =
  "Please give one available date and time in Pacific time, including AM or PM. Nothing has been booked.";
const date = new Intl.DateTimeFormat("en-US", {
  timeZone,
  year: "numeric",
  month: "long",
  day: "numeric",
  weekday: "long",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
function pacific(ms: number) {
  const p = Object.fromEntries(
    date.formatToParts(ms).map((x) => [x.type, x.value]),
  );
  const day = Date.parse(`${p.month} ${p.day}, ${p.year} UTC`);
  return { day, parts: p };
}

// An agent can propose a timestamp, never an approval. Match against the
// human's words independently, including both occurrences of a fall-back hour.
function requestedTime(text: string, start: number, sent: number) {
  const lower = text.toLowerCase().replace(/ +/g, " ");
  const clock = [
    ...lower.matchAll(
      /\b(?:(1[0-2]|0?[1-9])(?::([0-5]\d))? ?([ap])\.?m|([01]?\d|2[0-3]):([0-5]\d))\b/g,
    ),
  ];
  if (
    clock.length !== 1 ||
    /\b(?:cancel|never|not|don['’]t|est|edt|et|cst|cdt|utc|gmt)\b/.test(lower)
  )
    return false;
  const [, hour, minutes, meridiem, h24, m24] = clock[0];
  const h = h24
    ? Number(h24)
    : (Number(hour) % 12) + (meridiem === "p" ? 12 : 0);
  const { day, parts: p } = pacific(start);
  if (h !== Number(p.hour) || Number(minutes || m24 || 0) !== Number(p.minute))
    return false;
  const dates = lower.match(
    /\b(?:today|tomorrow|\d{4}-\d{2}-\d{2}|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}(?:,? \d{4})?)\b/g,
  );
  if (!dates) return false;
  const valid = [
    new Date(day).toISOString().slice(0, 10),
    p.weekday,
    p.weekday.slice(0, 3),
  ];
  for (const m of [p.month, p.month.slice(0, 3)])
    valid.push(`${m} ${p.day}`, `${m} ${p.day} ${p.year}`);
  const today = pacific(sent).day;
  if (day === today) valid.push("today");
  if (day === today + 86_400_000) valid.push("tomorrow");
  return dates.every((d) =>
    valid.some((v) => v.toLowerCase() === d.replace(",", "")),
  );
}

export async function previewReservation(
  text: string,
  context: Context,
  start: string,
) {
  const sent = Date.parse(context.sentAt || "");
  if (context.by !== "photon" || !Number.isFinite(sent)) return unpaired;
  if (
    text.length > 500 ||
    !instant.safeParse(start).success ||
    !requestedTime(text, Date.parse(start), sent)
  )
    return clarify;
  return runReservation(text.trim(), context, Date.parse(start));
}
