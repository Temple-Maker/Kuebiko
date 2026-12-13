import { z } from "zod";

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

export async function handleAvailabilityText(
  text: string,
): Promise<string | undefined> {
  const command = text
    .trim()
    .replace(/ +/g, " ")
    .replace(/[.!?]$/, "");
  const list = /^appointment providers$/i.test(command);
  const request = /^(?:check availability for|book with)(?: (.+))?$/i.exec(
    command,
  );
  if (!list && !request) return;
  const alias = request?.[1] ?? "";
  if (clinic.test(alias)) return;
  const providers = schedules();
  const provider = providers.get(alias.toLowerCase());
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
  if (!providers.size)
    return "I don’t have a saved calendar for this yet. Do you have their booking link? Nothing has been booked.";
  if (list || !alias) {
    const names = [...providers.values()].map((p) => p.name);
    return `Appointment providers\n${names.join("\n")}\nWhose openings should I check?`;
  }
  if (!provider)
    return "I don’t have that provider. Could you share their booking link? Nothing has been booked.";

  const { name, path } = provider;
  let summary: string;
  try {
    const [username, eventTypeSlug] = path.split("/");
    const times = (await calSlots({ username, eventTypeSlug })).slice(0, 3);
    summary = times.length
      ? [
          `Next openings for ${name} (${timeZone})`,
          ...times.map((t) => display.format(t)),
        ].join("\n")
      : `Cal.com shows no openings for ${name} in the next ${days} days (${timeZone}).`;
  } catch {
    summary = `I couldn’t check availability for ${name} right now.`;
  }
  return `${summary}\nNothing has been booked. See the full calendar and book on Cal.com.\nhttps://cal.com/${path}`;
}
