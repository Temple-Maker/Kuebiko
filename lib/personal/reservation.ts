import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { config } from "../config";
import { read, update, type DB, type Message } from "../store";
import { active, current, get, type Context } from "../autonomy/state";
import { mailbox } from "../mailbox/state";
import { matchesInbound } from "./tasks";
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
const normalized = (s: string) =>
  s.trim().toLowerCase().replaceAll("’", "'").replace(/ +/g, " ");
// A public availability alias must not silently switch calendars when the
// user asks to book. No public schedule is required for a direct event.
function sameCalendar(s: Settings) {
  const raw = process.env.KUEBIKO_SCHEDULES;
  if (!raw) return true;
  try {
    const schedules = z.record(z.string(), z.unknown()).parse(JSON.parse(raw));
    const matches = Object.entries(schedules).filter(
      ([name]) => normalized(name) === normalized(s.alias),
    );
    return (
      !matches.length ||
      (matches.length === 1 && matches[0][1] === s.username + "/" + s.slug)
    );
  } catch {
    return false;
  }
}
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
type Claim = {
  slot: string;
  approval: string;
  parentId?: string;
  start?: number;
  uid?: string;
  length?: number;
  confirmedAt?: number;
  attendeeHash?: string;
};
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
type Reply = "yes" | "no" | number;

const replyWords = (text: string) =>
  normalized(text)
    .replace(/(?:\.|!{1,3})$/, "")
    .replace(/, /g, " ");

// Only complete answers to the proposal count. A question, condition, edit,
// quoted answer or typed emoji must not authorize sharing attendee details.
// The caller separately verifies the signed text and the exact proposal.
export function affirmative(text: string): boolean {
  const answer = replyWords(text).replace(/ (?:please|thanks|thank you)$/, "");
  const prefix = /^(?:yes|yeah|yep|yup|sure|ok|okay|absolutely)(?: |$)/.exec(
    answer,
  );
  const rest = prefix ? answer.slice(prefix[0].length) : answer;
  if (!rest) return !!prefix;
  if (rest === "please do" || answer === "sure thing") return true;
  const action = rest.replace(/^please /, "");
  return (
    /^(?:go ahead(?: and book (?:it|that time))?|go for it|(?:book|schedule) (?:it|that|that time)(?: for me)?|do (?:it|that)|let's do it|i confirm)$/.test(
      action,
    ) ||
    /^(?:that )?(?:sounds|looks) (?:good|great)(?: to me)?$/.test(action) ||
    /^(?:that|that time|it) works(?: for me)?$/.test(action)
  );
}

function shortReply(text: string): Reply | undefined {
  if (affirmative(text)) return "yes";
  const answer = replyWords(text)
    .replace(/^please /, "")
    .replace(/ (?:please|thanks|thank you)$/, "");
  if (
    /^(?:no|nope|nah|not now|not yet|not this time|hold off|stop|skip it|let's skip it)$/.test(
      answer,
    ) ||
    /^(?:no )?(?:please )?(?:never ?mind|cancel(?: it)?|(?:don't|do not)(?: book(?: it| that| that time)?| do (?:it|that))?)$/.test(
      answer,
    )
  )
    return "no";
  const choice = answer
    .replace(/^(?:book|schedule|reserve|i'll take|let's do|let's go with) /, "")
    .replace(/^the /, "")
    .replace(/^(?:option |number |#)/, "")
    .replace(/ works(?: for me)?$/, "");
  if (/^(?:1|one|(?:1st|first)(?: (?:one|slot|option|time))?)$/.test(choice))
    return 1;
  if (/^(?:2|two|(?:2nd|second)(?: (?:one|slot|option|time))?)$/.test(choice))
    return 2;
  if (/^(?:3|three|(?:3rd|third)(?: (?:one|slot|option|time))?)$/.test(choice))
    return 3;
}
const mismatch =
  "I couldn’t match that reply to a current booking request. Check Cal.com before starting again.";
const uncertain =
  "I can’t verify the booking. Check your email and Cal.com before making another request. I won’t retry.";
const unpaired =
  "Use your paired phone for reservations. I couldn’t verify this request.";
const changed =
  "I couldn’t verify the same free event and time. I didn’t submit a booking. Check the calendar directly.";
const noConfig =
  "I don’t have a free appointment I can book directly. Do you have the provider’s booking link?";
const clarifyProvider = "Which provider did you mean? Nothing has been booked.";
const declined = "I cleared that request. Existing bookings are unchanged.";
const slotKey = (s: Settings, start: number) =>
  reservationSlot(s.eventTypeId, start);

// The signed Photon webhook writes the inbound record before invoking us.
// Bind each step to that record and the same pinned conversation. A later
// reservation message (including cancellation) supersedes any in-flight GET.
function ownerOf(db: DB) {
  const p = db.photonSpace;
  const { mock, projectId, apiKey, webhookSecret, spaceId } = config.photon;
  const line = process.env.PHOTON_SENDER_ID;
  if (
    mock ||
    !apiKey ||
    !webhookSecret ||
    !projectId ||
    !p?.spaceId ||
    !p.personId ||
    !p.senderId ||
    p.personId === p.senderId ||
    (spaceId && spaceId !== p.spaceId) ||
    (line && line !== p.senderId)
  )
    return;
  return hash(projectId, p.spaceId, p.personId, p.senderId);
}

function identity(db: DB, text: string, ctx: Context, like?: string) {
  const owner = ownerOf(db);
  if (
    !owner ||
    ctx.by !== "photon" ||
    !sourceTime.safeParse(ctx.sentAt).success ||
    !matchesInbound(db, text, ctx)
  )
    return;
  const msg = db.messages.findLast(
    (m) => m.channel === "photon" && m.direction === "in",
  );
  if (
    !msg ||
    msg.id !== ctx.photonId ||
    db.messages.some((row) => row.providerId === msg.id) ||
    (like !== undefined
      ? process.env.KUEBIKO_RICH_MESSAGES !== "1" ||
        msg.privateKind !== "reaction" ||
        msg.reactionTo !== like ||
        text !== "👍" ||
        db.messages.filter((row) => row.reactionTo === like).length !== 1
      : msg.privateKind !== undefined || msg.reactionTo !== undefined)
  )
    return;
  const received = Date.parse(msg.at);
  const sent = Date.parse(ctx.sentAt!);
  const now = Date.now();
  if (
    !(
      now - ttl < sent &&
      sent <= received + 2_000 &&
      received <= now &&
      received >= now - ttl
    )
  )
    return;
  return {
    owner,
    source: hash(msg.id),
    sent,
    received,
  };
}

function acceptedPrompt(db: DB, draft: Draft) {
  const matches = db.messages.filter(
    (m) =>
      m.channel === "photon" &&
      m.direction === "out" &&
      m.replyTo &&
      hash(m.replyTo) === draft.source,
  );
  const m = matches[0];
  if (
    matches.length !== 1 ||
    m.mocked !== false ||
    m.failed ||
    m.privateKind ||
    m.notification ||
    m.callbackOffer ||
    m.phoneOffer ||
    !m.providerId?.trim() ||
    hash(m.text) !== draft.promptHash ||
    !(Date.parse(m.at) >= draft.when && Date.parse(m.at) <= Date.now()) ||
    db.messages.some(
      (row) =>
        row.id === m.providerId ||
        (row !== m && (row.providerId === m.providerId || row.id === m.id)),
    )
  )
    return;
  const request = db.messages.find((row) => row.id === m.replyTo);
  if (
    !request ||
    request.privateKind ||
    !sourceTime.safeParse(request.photonOrigin?.sentAt).success ||
    !matchesInbound(db, request.text, {
      by: "photon",
      photonId: m.replyTo,
      sentAt: request.photonOrigin?.sentAt,
    }) ||
    !(Date.parse(request.at) <= draft.when) ||
    db.messages.indexOf(request) >= db.messages.indexOf(m)
  )
    return;
  return m;
}

function otherDecision(db: DB) {
  const now = Date.now();
  if (
    db.careDialog ||
    db.runs.some((r) => !r.endedAt) ||
    db.approvals.some((a) => a.status === "pending") ||
    db.messages.some(
      (m) =>
        m.channel === "photon" &&
        m.direction === "out" &&
        ((m.callbackOffer &&
          !m.callbackOffer.closedAt &&
          m.callbackOffer.expiresAt > now) ||
          (m.phoneOffer &&
            !m.phoneOffer.answeredAt &&
            now - Date.parse(m.at) < 3600000)),
    )
  )
    return true;
  const job = current();
  const mail = mailbox().draft;
  const contact = get<{ draft?: { created: number } }>(
    config.dataDir,
    "contact-email.json",
  )?.draft;
  return !!(
    (job && active(job.status)) ||
    (mail && !(mail.createdAt + ttl <= now)) ||
    (contact && !(contact.created + ttl <= now))
  );
}

function listText(s: Settings, details: string, choices: number[]) {
  return [
    `${s.alias} openings (${timeZone})`,
    bookingLink(s),
    details,
    ...choices.map((t, i) => `${i + 1}. ${display.format(t)}`),
    "Nothing is held or booked. Which time works for you?",
  ].join("\n");
}

function reviewText(s: Settings, details: string, start: number) {
  return [
    `Review a real booking with ${s.alias}`,
    bookingLink(s),
    `${display.format(start)} (${timeZone})`,
    details,
    `Attendee ${s.attendeeName} <${s.attendeeEmail}>`,
    "Nothing is booked yet. This preview expires in 5 minutes.",
    "Should I book this time and share your details with Cal.com and the host?",
  ].join("\n");
}

// A short reply belongs only to the immediately preceding accepted prompt.
// Reconstruct the visible choices or terms independently of the saved digest.
function currentPrompt(db: DB, draft: Draft, s: Settings, answerId?: string) {
  const thread = db.messages.filter((m) => m.channel === "photon");
  const prompt = acceptedPrompt(db, draft);
  if (!prompt || thread.at(answerId ? -2 : -1) !== prompt) return;
  if (answerId) {
    const answer = thread.at(-1);
    if (answer?.id !== answerId) return;
    const sent = Date.parse(answer.photonOrigin?.sentAt ?? "");
    if (!(Date.parse(prompt.at) <= Math.min(sent, Date.parse(answer.at))))
      return;
  }
  const expected = draft.review
    ? reviewText(s, draft.details, draft.review.start)
    : listText(s, draft.details, draft.choices);
  if (
    !(draft.when <= Date.now() && Date.now() < draft.when + ttl) ||
    draft.owner !== ownerOf(db) ||
    draft.configHash !== binding(s) ||
    !sameCalendar(s) ||
    prompt.text !== expected ||
    otherDecision(db)
  )
    return;
  return prompt;
}

/** Read-only candidate for reaction polling. Never mark a like here. */
export function pendingReservationParent(db: Ledger): Message | undefined {
  try {
    const log = db.calReservations,
      draft = log?.draft,
      s = configured();
    if (
      process.env.KUEBIKO_RICH_MESSAGES !== "1" ||
      !s ||
      !draft?.review ||
      log?.latest !== draft.source ||
      !(draft.review.start > Date.now())
    )
      return;
    const slot = slotKey(s, draft.review.start);
    if (
      log.claims.some((c) => c.slot === slot) ||
      manualConfirmationStart() === draft.review.start
    )
      return;
    const row = currentPrompt(db, draft, s);
    if (
      row &&
      !log.claims.some((c) => c.parentId === row.providerId) &&
      !db.messages.some((m) => m.reactionTo === row.providerId)
    )
      return row;
  } catch {
    return;
  }
}

export function isReservationPreview(db: DB, row: Message): boolean {
  return !!row && pendingReservationParent(db) === row;
}

type Check = {
  owner: string;
  source: string;
  configHash: string;
  settings: Settings;
  preview?: { start: number; when: string };
  approval?: {
    start: number;
    eventHash: string;
    expires: number;
    short?: { draft: Draft; parentId: string; like?: string };
  };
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
  const prompt = reviewText(s, draft.details, start);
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
  reply?: Reply,
  like?: string,
): string | Check {
  const who = identity(db, text, ctx, like);
  if (!who) return unpaired;
  const { owner, source, sent, received } = who;
  const log = (db.calReservations ??= { codes: [], claims: [] });
  if (
    log.latest === source ||
    log.claims.some((c) => c.approval === source) ||
    (reply && log.latest !== log.draft?.source)
  )
    return mismatch;
  log.latest = source;
  if (log.draft && !(Date.now() < log.draft.when + ttl)) delete log.draft;
  const draft = log.draft;
  if (
    draft &&
    (draft.owner !== owner || sent < draft.when || received < draft.when)
  )
    return mismatch;
  if (
    preview === undefined &&
    /^cancel reservation(?: draft)?[.!]?$/i.test(text)
  ) {
    if (!draft) return manageBooking;
    delete log.draft;
    return declined;
  }
  const s = configured();
  if (!s) {
    delete log.draft;
    return noConfig;
  }
  if (!sameCalendar(s)) return clarifyProvider;
  const check = { owner, source, configHash: binding(s), settings: s };
  if (preview !== undefined && reply === undefined) {
    const when = requestedProvider(text, s.alias);
    if (!when) return clarifyProvider;
    if (!requestedTime(when, preview, sent)) return clarify;
    delete log.draft;
    return { ...check, preview: { start: preview, when } };
  }
  if (!reply && bookingRequest(text) === "with " + normalized(s.alias)) {
    delete log.draft;
    return check;
  }
  if (/^reserve with\b/i.test(text))
    return "I can’t book directly with that provider. Do you have their booking link?";
  if (!draft || draft.configHash !== check.configHash) {
    delete log.draft;
    return mismatch;
  }
  const option = /^reserve option ([1-3])$/i.exec(text);
  const parent =
    reply || option
      ? currentPrompt(db, draft, s, ctx.photonId)
      : acceptedPrompt(db, draft);
  if (
    !parent?.providerId ||
    !(Date.parse(parent.at) <= Math.min(sent, received)) ||
    sent >= draft.when + ttl ||
    (ctx.parentMessageId !== undefined &&
      ctx.parentMessageId !== parent.providerId) ||
    (like !== undefined && (!draft.review || like !== parent.providerId))
  )
    return mismatch;
  if (reply === "no") {
    delete log.draft;
    return declined;
  }
  // "That works" can select a single opening, never approve a list.
  // With multiple choices, show fresh options so the next reply can pick one.
  let pick = typeof reply === "number" ? reply : Number(option?.[1]);
  if (reply === "yes" && !draft.review) {
    if (draft.choices.length !== 1) {
      delete log.draft;
      return check;
    }
    pick = 1;
  }
  const start = draft.choices[pick - 1];
  // A planner-supplied instant may corroborate a choice, never replace it.
  if (preview !== undefined && preview !== start) return mismatch;
  if (start && start > Date.now() && !draft.review)
    return review(log, draft, s, start, source);
  if (
    !draft.review ||
    (reply !== "yes" &&
      (!/^[a-f0-9]{6}$/.test(draft.review.code) ||
        !log.codes.includes(draft.review.code) ||
        text.toLowerCase() !== "confirm reservation " + draft.review.code))
  )
    return mismatch;
  // Consume the preview before any async work. Even an interrupted check needs
  // a new preview and a fresh, explicit confirmation.
  delete log.draft;
  return {
    ...check,
    approval: {
      start: draft.review.start,
      eventHash: draft.eventHash,
      expires: draft.when + ttl,
      short:
        reply === "yes"
          ? { draft, parentId: parent.providerId, like }
          : undefined,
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
    identity(db, text, ctx, approval?.short?.like)?.owner !== check.owner ||
    binding(configured()) !== check.configHash ||
    !sameCalendar(s)
  )
    return mismatch;
  const claimed = new Set(log.claims.map((c) => c.slot));
  const manual = manualConfirmationStart();
  if (manual !== undefined) claimed.add(slotKey(s, manual));
  const available = times.filter(
    (t) => t > now && t % 60_000 === 0 && !claimed.has(slotKey(s, t)),
  );
  if (approval) {
    const proof = approval.short;
    if (
      proof &&
      (log.draft ||
        currentPrompt(db, proof.draft, s, ctx.photonId)?.providerId !==
          proof.parentId ||
        log.claims.some((c) => c.parentId === proof.parentId))
    )
      return mismatch;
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
      parentId: proof?.parentId,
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
  const prompt = listText(s, details, choices);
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
    const { when, start } = check.preview;
    const matches = available.filter((t) =>
      requestedTime(when, t, Date.parse(ctx.sentAt!)),
    );
    if (matches.length !== 1 || matches[0] !== start)
      return clarify + "\n" + bookingLink(s);
    return review(log, draft, s, start, check.source);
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
    claim.length = event.lengthInMinutes;
    claim.confirmedAt = Date.now();
    claim.attendeeHash = hash(s.attendeeEmail);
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
  reply?: Reply,
  like?: string,
) {
  if (context.by !== "photon") return unpaired;
  let check: Check | undefined;
  let claimed = false;
  try {
    const action = update((db) =>
      begin(db, text, context, preview, reply, like),
    );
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

const manageBooking =
  "I can’t cancel or reschedule a confirmed booking here. Use the link in your Cal.com confirmation or contact the provider. I haven’t changed anything.";

export async function handleReservationText(
  text: string,
  context: Context,
): Promise<string | undefined> {
  text = text.trim();
  // Keep the explicit draft withdrawal on the existing signed path. It
  // also supersedes an in-flight availability check before a preview exists.
  if (
    context.by === "photon" &&
    /^cancel reservation(?: draft)?[.!]?$/i.test(text)
  )
    return runReservation(text, context);
  const change =
    /^(?:(?:can|could|would|will) you )?(?:please )?(cancel|move|change|reschedule) (?:(?:my|the|this|that) )?(?:(confirmed|cal(?:\.com)?|real) )?(?:appointment|reservation|meeting|booking|visit)((?: (?:with|to|for) .+)?)[.?!]?$/i.exec(
      text,
    );
  if (change && !/\bbright steps\b/i.test(text)) {
    const db: Ledger = read();
    if (!db.careDialog && !db.runs.some((r) => !r.endedAt)) {
      const pending = db.calReservations?.draft;
      if (
        pending &&
        Date.now() < pending.when + ttl &&
        !change[2] &&
        !change[3] &&
        context.by === "photon"
      ) {
        if (change[1].toLowerCase() === "cancel")
          return runReservation(text, context, undefined, "no");
        return "Nothing is booked yet. Ask me to book with the provider again to choose a different time.";
      }
      return manageBooking;
    }
  }
  if (context.by === "photon") {
    const request = bookingRequest(text);
    const s = request && configured();
    if (s) {
      const name = "with " + normalized(s.alias);
      if (request === name) return runReservation(text, context);
      // A dated request belongs to the planner, including "reserve with…".
      if (request.startsWith(name + " ") || request.startsWith(name + ", "))
        return;
    }
  }
  if (commands.test(text)) return runReservation(text, context);
  const reply = shortReply(text);
  if (!reply || context.by !== "photon") return;
  // Leave other conversations alone. A reply addressed to this draft but
  // failing its checks must not fall through and approve a different action.
  try {
    const db: Ledger = read(),
      draft = db.calReservations?.draft;
    if (!draft) return;
    const last = db.messages.findLast(
      (m) => m.channel === "photon" && m.direction === "out",
    );
    const target = (m: Message) =>
      !!m.replyTo && hash(m.replyTo) === draft.source;
    if (
      !(last && target(last)) &&
      !(
        context.parentMessageId &&
        db.messages.some(
          (m) => m.providerId === context.parentMessageId && target(m),
        )
      )
    )
      return;
    return runReservation(text, context, undefined, reply);
  } catch {
    return mismatch;
  }
}

// Called after the signed native like has been recorded, outside the lock.
// A thumbs-up sent as text can never enter this path.
export async function handleReservationLike(
  parentMessageId: string,
  context: Context,
): Promise<string | undefined> {
  if (
    process.env.KUEBIKO_RICH_MESSAGES !== "1" ||
    context.by !== "photon" ||
    !parentMessageId?.trim()
  )
    return;
  return runReservation("👍", context, undefined, "yes", parentMessageId);
}

const clarify =
  "What date and Pacific time did you have in mind for this provider? Nothing has been booked.";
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

// Take the provider only from the signed request. Require an affirmative
// booking verb and a whole alias, with just a date and time left to check.
function bookingRequest(text: string) {
  const request = normalized(text)
    .replace(/[.!?]$/, "")
    .replace(/,? please$/, "");
  return /^(?:please )?(?:(?:could|can|would|will) you (?:please )?|i(?:'d like| would like| want| need) to )?(?:book|schedule|reserve|arrange|set up|make)(?: me)?(?: (?:(?:a|an|my|the) )?(?:appointment|visit|meeting|session|call|slot))? (.+)$/.exec(
    request,
  )?.[1];
}

function requestedProvider(text: string, alias: string) {
  const action = bookingRequest(text);
  if (!action) return;
  const name = normalized(alias);
  const body = action.replace(/^(?:with|for) /, "");
  if (body.startsWith(name + " ") || body.startsWith(name + ", "))
    return body.slice(name.length).replace(/^,? /, "");
  const suffix = " with " + name;
  if (action.endsWith(suffix)) return action.slice(0, -suffix.length);
}

// Require the entire remainder to be one day and one time. Searching for
// those tokens anywhere would accept a longer alias such as "Coach Pacific".
const weekday =
  /(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)/;
const dateLabel =
  /(?:\d{4}-\d{2}-\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}(?:,? \d{4})?)/;
const dayPhrase = `(?:(?:on|for) )?(?:today|tomorrow|${dateLabel.source}|(?:(?:next|this) )?${weekday.source}(?:,? ${dateLabel.source})?)`;
const timeToken =
  /\b(?:(1[0-2]|0?[1-9])(?::([0-5]\d))? ?([ap])\.?m\.?|([01]?\d|2[0-3]):([0-5]\d))(?: (pacific(?: time)?|p[sd]t))?/;
const timePhrase = `(?:at )?${timeToken.source}`;
const singleTime = new RegExp(
  `^(?:${dayPhrase},? ${timePhrase}|${timePhrase},? ${dayPhrase})$`,
);
const dateToken = new RegExp(
  `\\b(?:today|tomorrow|${weekday.source}|${dateLabel.source})\\b`,
  "g",
);

// An agent can propose a timestamp, never an approval. Match against the
// human's words independently, including both occurrences of a fall-back hour.
function requestedTime(text: string, start: number, sent: number) {
  if (!singleTime.test(text)) return false;
  const [, hour, minutes, meridiem, h24, m24, zone] = timeToken.exec(text)!;
  const h = h24
    ? Number(h24)
    : (Number(hour) % 12) + (meridiem === "p" ? 12 : 0);
  const { day, parts: p } = pacific(start);
  if (h !== Number(p.hour) || Number(minutes || m24 || 0) !== Number(p.minute))
    return false;
  const dates = text.match(dateToken);
  if (!dates) return false;
  if (
    (zone === "pst" || zone === "pdt") &&
    !display.format(start).toLowerCase().endsWith(zone)
  )
    return false;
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
  if (text.length > 500 || !instant.safeParse(start).success) return clarify;
  const reply = shortReply(text.trim());
  if (typeof reply === "number")
    return runReservation(text.trim(), context, Date.parse(start), reply);
  return runReservation(text.trim(), context, Date.parse(start));
}
