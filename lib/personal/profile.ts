import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { verifiedMailRequest } from "../autonomy/mail";
import { config } from "../config";

type Context = { by: string; sentAt?: string; photonId?: string };
const defaults = { enabled: true, quietStart: 21, quietEnd: 9, snoozeUntil: 0 };
const file = () => path.join(config.dataDir, "profile.json");
const limit = 12;

// Store descriptions, never arbitrary chat or a redacted fragment of a command.
// Every word must belong to a non-identifying preference, including on reload.
const descriptors = new Set(
  [
    "early late mid morning mornings afternoon afternoons evening evenings night nights noon midday",
    "monday tuesday wednesday thursday friday saturday sunday mondays tuesdays wednesdays thursdays fridays saturdays sundays",
    "weekday weekdays weekend weekends daily weekly monthly workday workdays business hours time times",
    "pacific mountain central eastern local utc pt et ct mt",
    "appointments meetings slots scheduling reminders follow-ups updates calendars dates outings plans",
    "brief short concise detailed long simple clear friendly warm direct casual formal gentle practical specific",
    "quick minimal shorter longer low-key relaxed informal conversational straightforward plain",
    "replies responses answers messages summaries explanations examples lists bullet points bullets texts text emails email",
    "calls phone video virtual online remote in-person face-to-face contact communication check-ins",
    "quiet lively cozy outdoor outdoors indoor indoors outside inside nearby small group activities places spots",
    "walks walking parks hikes hiking cycling museums art books music concerts movies games theater theatre jazz",
    "live acoustic classical rock comedy shows film films galleries gardens beaches trails nature biking running",
    "food restaurants cafes cafés coffee tea shops vegetarian vegan spicy meals breakfast brunch lunch dinner",
    "thai chinese japanese indian italian french mexican pizza sushi noodles pasta tacos seafood desserts bakeries",
    "travel flights nonstop trains buses transit transport window aisle seats seating routes public",
    "free low-cost affordable options date ideas planning date-night fun active romantic",
    "available busy going work best breaks",
    "quickly slowly minimalist blue green yellow orange red gray grey purple pink black white colors",
    "the a an at on in for to over around after before between from during by with without and or except",
    "usually generally mostly only more less fewer earlier later very rather than instead of",
  ].join(" ").split(" "),
);
const budget = /^budget (?:up to |around |under )?\$(?:0|[1-9]\d{0,3})(?: (?:per (?:person|day|night|meal)|total))?$/;
const zone = /^(?:pacific|mountain|central|eastern|local|utc) time$/;

function safePreference(value: string) {
  if (!value || value.length > 120 || /[\p{C}\p{Zl}\p{Zp}]/u.test(value))
    return false;
  // A stated planning limit is data. It never authorizes a purchase.
  if (budget.test(value)) return true;
  const words = value
    .replace(/^usually (?:go|walk|run|eat|meet) /, "usually ")
    .replace(/\b(?:1[0-2]|0?[1-9])(?::[0-5]\d)? ?[ap]m\b/g, "time")
    .replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g, "time")
    .split(/,? +/);
  return words.every((word) => descriptors.has(word)) &&
    !/\b(?:email|text|clear) (?:the |my )?(?:meetings|appointments|slots|calendars|plans|updates|reminders|follow-ups)\b/.test(value);
}

const hour = z.number().int().min(0).max(23);
const profile = z.strictObject({
  settings: z.strictObject({
    enabled: z.boolean(),
    quietStart: hour,
    quietEnd: hour,
    snoozeUntil: z.number().int().nonnegative().max(8.64e15),
  }).refine((s) => s.quietStart !== s.quietEnd),
  items: z.array(z.strictObject({
    id: z.number().int().positive(),
    value: z.string().refine(safePreference),
  })).max(limit),
  next: z.number().int().positive(),
  updated: z.number().int().nonnegative(),
  seen: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(128),
});
type Profile = z.infer<typeof profile>;

function load(): Profile {
  try {
    return profile.parse(JSON.parse(fs.readFileSync(file(), "utf8")));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    return { settings: { ...defaults }, items: [], next: 1, updated: 0, seen: [] };
  }
}

export function proactiveSettings() {
  try {
    const settings = load().settings;
    if (settings.snoozeUntil <= Date.now()) settings.snoozeUntil = 0;
    return settings;
  } catch {
    // A damaged opt-out must never silently turn follow-ups back on.
    return { ...defaults, enabled: false };
  }
}

export function profileContext(): string[] {
  try {
    return load().items.map((item) => item.value);
  } catch {
    return [];
  }
}

const clock = (h: number) => (h % 12 || 12) + (h < 12 ? " am" : " pm");
const pacific = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit",
});

function summary({ items, settings: s }: Profile) {
  const mode = !s.enabled ? "paused" : s.snoozeUntil > Date.now()
    ? "snoozed until " + pacific.format(s.snoozeUntil) + " Pacific"
    : "on";
  return [
    items.length ? "Here’s what I remember." : "I haven’t saved any chat preferences yet.",
    ...items.map(({ id, value }) => id + ". " + value),
    "Follow-ups are " + mode + ". Quiet hours are " +
      clock(s.quietStart) + " to " + clock(s.quietEnd) + " Pacific.",
  ].join("\n");
}

function parseHour(text: string) {
  const time = /^(\d{1,2})(?::00)?\s*(am|pm)?$/i.exec(text);
  if (!time) return;
  const n = Number(time[1]);
  if (!time[2]) return n < 24 ? n : undefined;
  if (n >= 1 && n <= 12) return (n % 12) + (/pm/i.test(time[2]) ? 12 : 0);
}

// Only called with an authenticated, direct request. Replays must not remove
// a different item or resume follow-ups after a more recent opt-out.
function change(ctx: Context, apply: (p: Profile) => string) {
  const target = file();
  const lock = target + ".lock";
  const tmp = target + "." + randomUUID();
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(lock, { mode: 0o700 });
  try {
    const p = load();
    const at = ctx.by === "photon" ? Date.parse(ctx.sentAt!) : Date.now();
    const source = ctx.by === "photon"
      ? createHash("sha256").update(ctx.photonId!).digest("hex")
      : undefined;
    if (at < p.updated || (source && p.seen.includes(source)))
      return "That message is old or already handled. Your profile hasn’t changed.";
    const reply = apply(p);
    p.updated = at;
    if (source) p.seen = [source, ...p.seen].slice(0, 128);
    fs.writeFileSync(tmp, JSON.stringify(profile.parse(p)), {
      flag: "wx", mode: 0o600, flush: true,
    });
    fs.renameSync(tmp, target);
    return reply;
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmdirSync(lock);
  }
}

// Only accept a complete first-person statement from the current user.
// The model can select a quote, but can't complete, rewrite or negate it.
function clauses(text: string) {
  if (
    text.length > 500 ||
    /[\p{C}\p{Zl}\p{Zp}“”"\x60]|https?:|@/iu.test(text) ||
    /\b(?:draft|quote|forward|rewrite|translate|pretend|saying|says|said|wrote|example|hypothetical|do not remember|don['’]?t (?:save|remember))\b/i.test(text)
  ) return [];
  return text.trim().split(/(?<=[.!?]) +|(?<!actually), +(?=(?:please|can you|could you|would you|my budget is|i (?:like|prefer|usually))\b)/i);
}

function statement(part: string) {
  const normalized = part.normalize("NFKC").toLowerCase()
    .replace(/ +/g, " ").replace(/[.!]$/, "");
  const phrase = normalized.replace(/^(?:please )?remember that /, "");
  const explicit = phrase !== normalized;
  const plain = phrase.replace(/^actually,? /, "").replace(/ now$/, "");
  let value: string;
  if (plain.startsWith("my budget is ")) {
    value = plain.replace("my budget is ", "budget ");
    if (!budget.test(value)) return;
  } else if (/^(?:please )?use /.test(plain)) {
    value = plain.replace(/^(?:please )?use /, "");
    if (!zone.test(value)) return;
  } else {
    value = plain.replace(/^i (?:now |usually )?(?:prefer|like|enjoy|love) /, "")
      .replace(/^i usually /, "usually ");
    if (value === plain && !explicit) return;
  }
  const [current, previous, extra] = value.split(/ instead of |,? not /);
  if (
    extra !== undefined ||
    !safePreference(current) ||
    (previous !== undefined && !safePreference(previous))
  ) return;
  return {
    value: current,
    previous,
    correction: phrase !== plain || plain.startsWith("i now "),
  };
}

function topic(value: string) {
  if (budget.test(value)) return "budget";
  if (zone.test(value)) return "time zone";
  if (/\b(?:replies|responses|answers|summaries|explanations)\b/.test(value))
    return "style";
  if (/\b(?:mornings?|afternoons?|evenings?|weekdays?|weekends?|appointments|meetings|slots)\b/.test(value))
    return "timing";
}

const remembered = "I’ll keep that in mind.";
type Fact = NonNullable<ReturnType<typeof statement>>;

function retain(ctx: Context, facts: Fact[]) {
  return change(ctx, (p) => {
    for (const { value, previous, correction } of facts) {
      const key = topic(value);
      if (previous) {
        p.items = p.items.filter((item) => item.value !== previous);
      } else if (key && (correction || key === "budget" || key === "time zone")) {
        p.items = p.items.filter((item) => topic(item.value) !== key || item.value === value);
      }
      if (p.items.some((item) => item.value === value)) continue;
      if (p.items.length >= limit)
        return "I’m out of space for new preferences. Is there one you’d like me to forget?";
      p.items.push({ id: p.next++, value });
    }
    return remembered;
  });
}

export function rememberPreference(text: string, ctx: Context, quote: string): boolean {
  try {
    const exact = clauses(text).find(
      (part) => part === quote || part.replace(/[.!]$/, "") === quote,
    );
    const fact = exact && statement(exact);
    if (!fact || (ctx.by !== "web" && !verifiedMailRequest(text, ctx))) return false;
    return retain(ctx, [fact]) === remembered;
  } catch {
    return false;
  }
}

export function handleProfileText(text: string, ctx: Context): string | undefined {
  const command = text.trim().replace(/^please +/i, "").replace(/[.!]$/, "");
  const view = /^(?:(?:(?:show|view) (?:me )?)?my (?:profile|preferences)|what (?:do you remember about me|are my preferences))\??$/i.test(command);
  const remember = /^remember that\b/i.test(command);
  const forget = /^forget (?:my preferences|preference #?([1-9]\d*)|(?:that i (?:prefer|like|enjoy|love)|my preference for) (.+))$/i.exec(command);
  const follow = /^(pause|stop|resume|snooze) (?:my )?follow[ -]?ups\b(.*)$/is.exec(command);
  const quiet = /^(?:set )?(?:my )?quiet hours\b(.*)$/is.exec(command);
  const control = view || forget || follow || quiet;
  const parts = control ? [] : clauses(text);
  // A mixed request still needs the planner after preferences are recorded.
  const quietLearning = !control && (!remember || parts.length > 1);

  try {
    const facts = parts.map(statement).filter((item) => item !== undefined);
    if (quietLearning && !facts.length) return;
    if (ctx.by !== "web" && !verifiedMailRequest(text, ctx))
      return "Use your private chat or paired phone to manage your profile.";
    if (view || (quiet && !quiet[1].trim())) return summary(load());
    if (!control) {
      if (!facts.length)
        return "I didn’t save that. Try a short preference without private details or instructions.";
      const result = retain(ctx, facts);
      return quietLearning ? undefined : result;
    }
    if (forget) {
      return change(ctx, (p) => {
        if (!forget[1] && !forget[2]) {
          p.items = [];
          return "I cleared your chat preferences. Follow-up settings and contact details are unchanged.";
        }
        const index = p.items.findIndex((item) => forget[2]
          ? item.value === forget[2].toLowerCase()
          : item.id === Number(forget[1]));
        if (index < 0) return "I couldn’t find that saved preference.";
        p.items.splice(index, 1);
        return "I’ve forgotten that preference.";
      });
    }
    if (quiet) {
      const hours = quiet[1].trim().replace(/^from +/i, "")
        .replace(/ +(?:pacific|pt)$/i, "").split(/\s*(?:to|[-–—])\s*/i);
      const [start, end] = hours.map(parseHour);
      if (hours.length !== 2 || start == null || end == null || start === end)
        return "Choose two different whole hours, like “quiet hours 10 pm to 8 am” Pacific.";
      return change(ctx, ({ settings }) => {
        settings.quietStart = start;
        settings.quietEnd = end;
        return "I’ll keep follow-ups quiet from " + clock(start) + " to " + clock(end) + " Pacific.";
      });
    }
    if (follow) {
      const mode = follow[1].toLowerCase();
      const duration = /^(?:for )?([1-9]\d*) (minute|hour|day)s?$/i.exec(follow[2].trim());
      const minutes = duration
        ? Number(duration[1]) * (/day/i.test(duration[2]) ? 1440 : /hour/i.test(duration[2]) ? 60 : 1)
        : 1440;
      if ((follow[2].trim() && (mode !== "snooze" || !duration)) || minutes > 43200)
        return "Try “pause follow-ups”, “resume follow-ups” or “snooze follow-ups for 2 hours” (up to 30 days).";
      return change(ctx, ({ settings }) => {
        if (mode === "snooze") {
          if (!settings.enabled) return "Your follow-ups are already paused.";
          settings.snoozeUntil = Date.now() + minutes * 60_000;
          return "I’ll hold follow-ups until " + pacific.format(settings.snoozeUntil) + " Pacific.";
        }
        settings.snoozeUntil = 0;
        settings.enabled = mode === "resume";
        return settings.enabled ? "Follow-ups are back on." : "Follow-ups paused. Say “resume follow-ups” when you’re ready.";
      });
    }
  } catch {
    if (!quietLearning)
      return "I couldn’t access your preferences. Check them before trying again.";
  }
}
