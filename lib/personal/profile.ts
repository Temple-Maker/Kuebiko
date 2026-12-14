import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { verifiedMailRequest } from "../autonomy/mail";
import { config } from "../config";
import { requestAfterCourtesy } from "./request-language";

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
    "sports playing tennis pickleball basketball baseball softball football soccer volleyball badminton golf bowling",
    "swimming kayaking canoeing paddleboarding paddle boarding surfing sailing climbing skiing snowboarding camping fishing",
    "yoga pilates fitness dancing dance skating hiking backpacking birdwatching photography painting crafts pottery",
    "reading writing cooking baking gardening chess board puzzles concerts festivals markets events classes lessons workshops",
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

function followStatus(s: Profile["settings"]) {
  const mode = !s.enabled ? "paused" : s.snoozeUntil > Date.now()
    ? "snoozed until " + pacific.format(s.snoozeUntil) + " Pacific"
    : "on";
  return "Follow-ups are " + mode + ".";
}

function summary({ items, settings: s }: Profile) {
  return [
    items.length ? "Here’s what I remember." : "I haven’t saved any chat preferences yet.",
    ...items.map(({ id, value }) => id + ". " + value),
    followStatus(s) + " Quiet hours are " +
      clock(s.quietStart) + " to " + clock(s.quietEnd) + " Pacific.",
  ].join("\n");
}

type FollowRequest = "pause" | "resume" | "status" | "duration" | { minutes: number };

// Match the whole request. Singular follow-ups and named reminders belong
// to other handlers. Authentication always uses the original message.
function followRequest(raw: string): FollowRequest | undefined {
  if (raw.length > 500 || /[\p{C}\p{Zl}\p{Zp}]/u.test(raw)) return;
  const text = requestAfterCourtesy(raw).toLowerCase()
    .replaceAll("’", "'").replace(/[‐‑]/g, "-").replace(/ +/g, " ")
    .replace(/[.!?]$/, "").replace(/,? (?:please|thanks|thank you)$/, "")
    .replace(/^(?:please,? )?(?:(?:could|can|would|will) (?:you|we) (?:please )?|you can )?/, "")
    .replace(/\b(?:(?:my|your|the) )?(?:(?:(?:automatic|automated|proactive) )?follow[ -]?ups|(?:automatic|automated|proactive) check[ -]?ins)\b/, "follow-ups");

  if (
    /^are follow-ups (?:still )?(?:on|off|active|enabled|disabled|paused|snoozed|on hold)$/.test(text) ||
    /^(?:follow-ups status|what(?:'s| is) the status of follow-ups|are you still sending me follow-ups)$/.test(text)
  ) return "status";

  if (
    /^(?:(?:pause|stop|disable|stop sending me|hold off on|take a break from) follow-ups|put follow-ups on hold|(?:turn|switch) (?:off follow-ups|follow-ups off)|stop (?:checking in|following up)(?: with me)?)(?: for (?:now|a bit|a while))?$/.test(text)
  ) return "pause";

  if (
    /^(?:resume|enable|restart|start sending me|bring back) follow-ups(?: again| now)?$/.test(text) ||
    /^(?:turn|switch) (?:follow-ups (?:back )?on|(?:back )?on follow-ups)(?: now)?$/.test(text) ||
    /^i(?:'m| am) ready for follow-ups again$/.test(text) ||
    /^start (?:checking in|following up)(?: with me)? again(?: now)?$/.test(text)
  ) return "resume";

  if (text === "snooze follow-ups") return { minutes: 1440 };
  if (/^snooze follow-ups for (?:now|a bit|a while)$/.test(text)) return "duration";
  const timed = /^(?:snooze|pause) follow-ups (?:for )?(\d+|a|an|one|two|three|four|five|ten|fifteen|thirty) (minute|hour|day)s?$/.exec(text);
  if (!timed) return;
  const amounts: Record<string, number> = {
    a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, ten: 10, fifteen: 15, thirty: 30,
  };
  const count = amounts[timed[1]] ?? Number(timed[1]);
  const minutes = count * (timed[2] === "day" ? 1440 : timed[2] === "hour" ? 60 : 1);
  return minutes >= 1 && minutes <= 43200 ? { minutes } : "duration";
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
  if (/^(?:indoors?|outdoors?|inside|outside)(?: (?:activities|outings|places|spots))?$/.test(value))
    return "setting";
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
  const follow = followRequest(text);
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
    if (follow === "status") return followStatus(load().settings);
    if (follow === "duration")
      return "How long should I hold follow-ups? I can snooze them for a minute to 30 days.";
    if (view || (quiet && !quiet[1].trim())) return summary(load());
    if (!control) {
      if (!facts.length)
        return "I didn’t save that. I can remember some interests, times, budgets and reply styles. Try a short phrase like “I prefer morning walks.”";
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
        return "When should I start and stop keeping quiet? I can use whole hours in Pacific time.";
      return change(ctx, ({ settings }) => {
        settings.quietStart = start;
        settings.quietEnd = end;
        return "I’ll keep follow-ups quiet from " + clock(start) + " to " + clock(end) + " Pacific.";
      });
    }
    if (follow) {
      return change(ctx, ({ settings }) => {
        if (typeof follow === "object") {
          if (!settings.enabled) return "Your follow-ups are already paused.";
          settings.snoozeUntil = Date.now() + follow.minutes * 60_000;
          return "I’ll hold follow-ups until " + pacific.format(settings.snoozeUntil) + " Pacific.";
        }
        settings.snoozeUntil = 0;
        settings.enabled = follow === "resume";
        return settings.enabled ? "Follow-ups are back on." : "I’ve paused follow-ups until you’re ready to resume.";
      });
    }
  } catch {
    if (!quietLearning)
      return "I couldn’t access your preferences. Check them before trying again.";
  }
}
