import { z } from "zod";
import { verifiedMailRequest } from "../autonomy/mail";
import type { Context } from "../autonomy/state";
import { read } from "../store";

export const timeZone = "America/Los_Angeles";
const days = 14;
export const display = new Intl.DateTimeFormat("en-US", {
  timeZone,
  weekday: "short",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
const clinic = /\b(?:bright[ _-]?steps|maya|speech therapy)\b/i;
export const providerName = z
  .string()
  .regex(/^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} '_’-]|\.(?= )){0,47}$/u)
  .refine((s) => !clinic.test(s) && s === s.trim());
export const calSlug = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/i);
const dateFilter =
  /^(?:(?:on|next|this) )?(?:today|tomorrow|week|weekend|morning|afternoon|evening|mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|\d{1,2}(?::\d{2})? ?[ap]m)\b/i;

// Route a dated request for the configured event to the planner. This
// recognizes phrasing only. previewReservation checks the requested instant
// independently against the original message and live Pacific slots.
const weekday =
  /(?:next |this )?(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)/;
const calendarDate =
  /(?:\d{4}-\d{2}-\d{2}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}(?:,? \d{4})?)/;
const day = `(?:today|tomorrow|${weekday.source}(?:,? ${calendarDate.source})?|${calendarDate.source})`;
const clock =
  /(?:at )?(?:\d{1,2}(?::\d{2})? ?[ap]\.?m\.?|\d{1,2}:\d{2})(?: (?:pacific(?: time)?|p[sd]t))?/;
const datedTime = new RegExp(
  `^(?:(?:(?:on|for) )?${day},? ${clock.source}|${clock.source} (?:on )?${day})(?:,? please)?$`,
  "i",
);
function explicitReservation(request: string) {
  const raw = process.env.KUEBIKO_CAL_EVENT;
  if (!raw) return false;
  try {
    const { alias } = z
      .object({ alias: providerName, free: z.literal(true) })
      .parse(JSON.parse(raw));
    const name = alias.replace(/ +/g, " ").toLowerCase();
    if (request.slice(0, name.length).toLowerCase() !== name) return false;
    const suffix = request.slice(name.length);
    return /^,? /.test(suffix) && datedTime.test(suffix.replace(/^,? /, ""));
  } catch {
    return false;
  }
}

// Only server-configured, two-segment public event paths can leave this handler.
function schedules() {
  const providers = new Map<string, { name: string; path: string }>();
  try {
    const config: unknown = JSON.parse(process.env.KUEBIKO_SCHEDULES || "{}");
    if (!config || typeof config !== "object" || Array.isArray(config))
      return providers;
    for (const [alias, path] of Object.entries(config)) {
      const name = alias.trim().replace(/ +/g, " ");
      if (
        !providerName.safeParse(name).success ||
        typeof path !== "string" ||
        path.split("/").length !== 2 ||
        !path.split("/").every((s) => calSlug.safeParse(s).success)
      )
        continue;
      const key = name.toLowerCase();
      if (providers.has(key)) throw Error("Ambiguous appointment provider");
      providers.set(key, { name, path });
    }
  } catch {
    providers.clear();
  }
  return providers;
}

// Cal.com documents both ISO timestamps and { start } entries for time slots.
export const instant = z.union([
  z.iso.datetime({ offset: true }),
  z.iso.datetime({ offset: true, precision: -1 }),
]);
const slots = z.object({
  status: z.literal("success"),
  data: z.record(
    z.iso.date(),
    z.array(z.union([instant, z.object({ start: instant })])),
  ),
});

export async function calGet(
  endpoint: "slots" | "event-types",
  query: Record<string, string>,
  apiKey?: string,
) {
  const url = new URL("https://api.cal.com/v2/" + endpoint);
  url.search = new URLSearchParams(query).toString();
  const response = await fetch(url, {
    method: "GET",
    headers: {
      "cal-api-version": endpoint === "slots" ? "2024-09-04" : "2026-06-12",
      Accept: "application/json",
      ...(apiKey ? { Authorization: "Bearer " + apiKey } : {}),
    },
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(5_000),
  });
  return calResponse(response);
}

export async function calResponse(response: Response): Promise<unknown> {
  if (!response.ok || response.redirected || !response.body)
    throw Error("Could not verify response");

  // Bound the decoded body even when the response is compressed or chunked.
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 512 * 1024) {
      await reader.cancel();
      throw Error("Oversized response");
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks).toString());
}

export async function calSlots(
  event: { username: string; eventTypeSlug: string } | { eventTypeId: string },
  apiKey?: string,
) {
  const start = Date.now();
  const end = start + days * 86_400_000;
  const response = await calGet(
    "slots",
    {
      ...event,
      start: new Date(start).toISOString(),
      end: new Date(end).toISOString(),
      timeZone,
    },
    apiKey,
  );
  const { data } = slots.parse(response);
  const now = Date.now();
  const times = new Set<number>();
  for (const day of Object.values(data)) {
    for (const slot of day) {
      const at = Date.parse(typeof slot === "string" ? slot : slot.start);
      if (at > now && at < end) times.add(at);
    }
  }
  return [...times].sort((a, b) => a - b);
}

const clean = (s: string) =>
  s
    .trim()
    .replace(/ +/g, " ")
    .replace(/[.!?]$/, "");
const plainRequest = (s: string) =>
  s.replace(/^(?:(?:could|can|would|will) you )?(?:please )?/i, "");
const withoutPlease = (s: string) => s.replace(/,? please$/i, "");
const alternatives = new Intl.ListFormat("en", { type: "disjunction" });
const needLink = "Can you share the provider’s booking link?";

function providerQuestion(command: string, names: string[]) {
  const list =
    /^(?:appointment providers|check availability for|book with)$/i.test(
      command,
    );
  if (
    !list &&
    !/^(?:who can I book(?: an appointment)? with|which (?:appointment )?(?:providers|calendars) can you check|whose (?:availability|calendars?|openings) can you check|check (?:appointment )?availability|show me (?:the )?appointment providers)$/i.test(
      withoutPlease(plainRequest(command)),
    )
  )
    return;
  if (!names.length) return "I don’t have any calendars saved yet. " + needLink;
  // The planner uses the heading and one alias per line as evidence.
  if (list || names.length > 4)
    return `Appointment providers\n${names.join("\n")}\nWhose openings should I check?`;
  return `I can check openings with ${alternatives.format(names)}. Who would you like to see?`;
}

// An everyday question can select a saved calendar only by its entire name.
// Leave dates, multiple providers and other qualifications to the planner.
const questions = [
  /^when(?: is|['’]s) (.+) (?:next )?(?:available|free)$/i,
  /^when can I (?:see|book(?: an appointment)? with) (.+)$/i,
  /^does (.+) have (?:any )?(?:openings|availability|available appointments)$/i,
  /^(?:what['’]s|what is|when is|check|show me) (.+)['’]s (?:calendar|availability|openings|next opening)$/i,
  /^(?:check|show me) (?:appointment )?(?:availability|openings) (?:for|with) (.+)$/i,
  /^(?:(?:are there )?any openings|(?:what['’]s|what is|when is) the next (?:available )?(?:appointment|opening)) with (.+)$/i,
];

function requestedName(text: string) {
  for (const pattern of questions) {
    const match = pattern.exec(text);
    if (match) return match[1];
  }
}

function providerPattern(names: string[]) {
  const options = names
    .toSorted((a, b) => b.length - a.length)
    .map((name) => name.replaceAll(".", "\\."))
    .join("|");
  const word = "[\\p{L}\\p{M}\\p{N}_'’-]";
  return new RegExp(`(?<!${word})(${options})(?:['’]s)?(?!${word})`, "giu");
}

function multipleProviders(alias: string, names: string[]) {
  if (names.length < 2) return false;
  const pattern = providerPattern(names);
  return (
    new Set(Array.from(alias.matchAll(pattern), (hit) => hit[1].toLowerCase()))
      .size > 1
  );
}

const windowDay =
  /\b(?:mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs?|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/g;
// A time following a saved name belongs to the planner, even if the window
// is ambiguous. Never turn a partial alias match into a calendar read.
const timeSuffix = new RegExp(
  `^,? (?:(?:on|for|for a) )?(?:${day}|${windowDay.source}|before|after|at|noon|midnight|${clock.source})\\b`,
  "i",
);
function qualifiedCalendar(alias: string, names: string[]) {
  const request = alias.toLowerCase();
  return names.some(
    (name) =>
      request.startsWith(name.toLowerCase()) &&
      timeSuffix.test(request.slice(name.length)),
  );
}

const windowTime =
  /\b(?:(after|before|at) )?(?:(0?[1-9]|1[0-2])(?::([0-5]\d))? ?([ap])m|(0\d|1[3-9]|2[0-3]):([0-5]\d)|(noon|midnight))(?: (pacific(?: time)?|p[sd]?t))?\b/g;

function clockMinutes(hour: string, minute = "00", period?: string) {
  let h = Number(hour);
  if (period) h = (h % 12) + (period.toLowerCase().startsWith("p") ? 12 : 0);
  return h * 60 + Number(minute);
}

// Only the planner supplies this turn's original words. Accept one positive
// calendar constraint. Never infer a date, convert a foreign time zone, or
// silently drop part of a range, alternative, exclusion or softer preference.
function requestedWindow(text: string | undefined, names: string[]) {
  if (!text || text.length > 1000) return;
  const input = text
    // Mask a name like “Thursday Studio”, without erasing a weekday or
    // qualifier elsewhere in the request that happens to be another alias.
    .replace(providerPattern(names), (match, _, index) => {
      const prefix = text.slice(0, index);
      return /\b(?:for|with|check|does|is|see|try|or) +$/i.test(prefix) ||
        /['’]s$/i.test(match) ||
        (!prefix && match.includes(" "))
        ? " provider "
        : match;
    })
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/([ap])\.m\.?/g, "$1m")
    .replace(/\s+/g, " ");
  const [weekday, otherDay] = input.matchAll(windowDay);
  const [time, otherTime] = input.matchAll(windowTime);
  if ((!weekday && !time) || otherDay || otherTime) return;
  const rest = input
    .replace(/\b(?:do not|don't) book(?: anything)?(?= *[.!?]| *$)/g, " ")
    .replace(windowDay, " ")
    .replace(windowTime, " ")
    .replace(/\b(?:if it's full|i'm|i am|what's|when's)\b/g, " ")
    .replace(
      /\b(?:actually|only|free|available|availability|check|show|find|look|up|see|any|anything|then|please|can|could|would|you|i|me|we|when|what|does|have|are|is|there|a|an|the|on|for|with|provider|calendar|appointments?|openings?|slots?|times?|instead|try)\b/g,
      " ",
    );
  if (/[^ .,!?]/.test(rest)) return;

  const day = weekday?.[0].slice(0, 3);
  const [, relation, hour, minute, period, h24, m24, named, zone] = time ?? [];
  const target =
    time &&
    clockMinutes(
      named === "noon" ? "12" : (h24 ?? hour ?? "0"),
      m24 ?? minute,
      period,
    );
  return (ms: number) => {
    // Use the same Pacific wall clock the receipt displays, not the UTC
    // date or the date key under which the provider grouped the slot.
    const local = Object.fromEntries(
      display.formatToParts(ms).map((p) => [p.type, p.value]),
    );
    if (day && local.weekday.toLowerCase() !== day) return false;
    if (target === undefined) return true;
    if (
      (zone === "pdt" || zone === "pst") &&
      local.timeZoneName.toLowerCase() !== zone
    )
      return false;
    const start = clockMinutes(local.hour, local.minute, local.dayPeriod);
    if (relation === "after") return start > target;
    if (relation === "before") return start < target;
    return start === target;
  };
}

// A short answer like “Tutor” only makes sense immediately after our own
// provider question. Check both human messages, including their signed
// origins on Photon, and never search past a newer turn.
function answersQuestion(text: string, ctx: Context, names: string[]) {
  const phone = ctx.by === "photon";
  if (
    !phone &&
    (ctx.by !== "web" ||
      ctx.parentMessageId !== undefined ||
      ctx.photonId !== undefined)
  )
    return false;
  const { messages } = read();
  const rows = messages
    .filter((m) => m.channel === (phone ? "photon" : "console"))
    .slice(-3);
  const [source, prompt, answer] = rows;
  if (
    rows.length !== 3 ||
    source.direction !== "in" ||
    prompt.direction !== "out" ||
    answer.direction !== "in" ||
    answer.text !== text ||
    prompt.text !== providerQuestion(clean(source.text), names) ||
    rows.some(
      (m) =>
        m.failed ||
        m.mocked ||
        m.privateKind ||
        m.notification ||
        m.reactionTo ||
        m.reactionSource,
    )
  )
    return false;
  const [start, asked, answered] = rows.map((m) => Date.parse(m.at));
  const now = Date.now();
  if (
    !(
      now - start < 5 * 60_000 &&
      start <= asked &&
      asked <= answered &&
      answered <= now
    )
  )
    return false;
  if (!phone) return true;
  return (
    prompt.mocked === false &&
    !!prompt.providerId?.trim() &&
    prompt.replyTo === source.id &&
    (ctx.parentMessageId === undefined ||
      ctx.parentMessageId === prompt.providerId) &&
    !messages.some(
      (m) =>
        m !== prompt &&
        (m.providerId === prompt.providerId || m.id === prompt.providerId),
    ) &&
    answer.id === ctx.photonId &&
    Date.parse(ctx.sentAt ?? "") >= asked &&
    verifiedMailRequest(text, ctx) &&
    verifiedMailRequest(source.text, {
      by: "photon",
      photonId: source.id,
      sentAt: source.photonOrigin?.sentAt,
    })
  );
}

export async function handleAvailabilityText(
  text: string,
  ctx?: Context,
  windowText?: string,
): Promise<string | undefined> {
  const command = clean(text);
  if (clinic.test(command)) return;
  const providers = schedules();
  const names = [...providers.values()].map((p) => p.name);
  const question = providerQuestion(command, names);
  if (question) return question;
  const request = /^(?:check availability for|book with) (.+)$/i.exec(command);
  const plain = plainRequest(command);
  const named =
    request?.[1] ??
    requestedName(plain) ??
    (plain === withoutPlease(plain)
      ? undefined
      : requestedName(withoutPlease(plain)));
  // Prefer the complete alias, even when its last word is “Please”.
  const alias = named ?? command;
  const provider =
    providers.get(alias.toLowerCase()) ??
    providers.get(withoutPlease(alias).toLowerCase());
  if (!named) {
    if (
      !ctx ||
      !provider ||
      /^(?:yes|no|ok|sure|cancel|stop|help|status|more|\d+)$/i.test(
        provider.name,
      ) ||
      !answersQuestion(text, ctx, names)
    )
      return;
  }
  if (!provider && (!request || multipleProviders(alias, names))) return;
  if (
    !provider &&
    /^check availability for /i.test(command) &&
    qualifiedCalendar(alias, names)
  )
    return;
  if (!provider && /^book with /i.test(command) && explicitReservation(alias))
    return;
  if (
    !provider &&
    (dateFilter.test(alias) ||
      /^(?:on )?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d{1,2}\b/i.test(
        alias,
      ) ||
      /\b(?:appointments?|visits?|openings|slots?)\b/i.test(alias))
  )
    return;
  if (!provider)
    return (
      "I don’t have that calendar. " +
      (/^book with /i.test(command) ? "Nothing has been booked. " : "") +
      needLink
    );

  const { name, path } = provider;
  let summary: string;
  try {
    const [username, eventTypeSlug] = path.split("/");
    const all = await calSlots({ username, eventTypeSlug });
    const matches = requestedWindow(windowText, names);
    const times: number[] = [];
    for (const ms of all) {
      if (!matches || matches(ms)) times.push(ms);
      if (times.length === 3) break;
    }
    summary = times.length
      ? [
          `Next openings for ${name} (${timeZone})`,
          ...times.map((t) => display.format(t)),
        ].join("\n")
      : all.length
        ? `Cal.com shows no openings for ${name} in the next ${days} days that match your requested time (${timeZone}). Other times are available.`
        : `Cal.com shows no openings for ${name} in the next ${days} days (${timeZone}).`;
  } catch {
    summary = `I couldn’t check availability for ${name} right now.`;
  }
  return `${summary}\nNothing has been booked. See the full calendar and book on Cal.com.\nhttps://cal.com/${path}`;
}
