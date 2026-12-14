import { reminderSelection } from "./reminder-selection";
import { repeatLabel, cancellationReceipt, matchesReminderReceipt, reminderAlert, reminderReceipt, reminderTiming } from "./reminder-copy";
import { reminderCancellationRequest, requestAfterCourtesy } from "./request-language";
import { requestedList, requestedReminderHistory } from "./reminder-list";
import { activityAndTime, reminderOpening, reminderTime, timeInActivity } from "./reminder-language";
import {
  reminderAnswer,
  reminderQuestion,
  reminderReference,
} from "./reminder-dialog";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { active, current, get, type Context } from "../autonomy/state";
import { config } from "../config";
import { read, update, type DB } from "../store";

type Item = {
  text: string;
  createdAt: number;
  owner?: string;
  source?: string;
};
type Task = Item & { done?: boolean; completedBy?: string };
type Reminder = Item & {
  owner: string;
  source: string;
  changedBy?: string;
  // The last accepted repeat, used to bind a reply to its exact alert.
  lastOccurrence?: number;
  due: number;
  status: "scheduled" | "canceled" | "unconfirmed" | "accepted" | "expired";
  repeat?: {
    interval?: number;
    calendar?: CalendarRule;
    label: string;
    remaining?: number;
    until?: number;
  };
};

// Keep this single account's personal list in the existing config.dataDir
// ledger. Its atomic update also serializes changes across host processes.
// Never reuse a number: a repeated "complete task 1" must not affect task 2.
type Ledger = DB & {
  calReservations?: { draft?: { when: number } };
  personal?: {
    tasks: Task[];
    reminders: Reminder[];
    cancellations?: string[];
    namedCompletions?: string[];
    choice?: ReminderChoice;
  };
};

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export function pairing(db: DB) {
  const p = db.photonSpace;
  if (!p?.spaceId || !p.personId || !p.senderId) return;
  const { spaceId, projectId, mock } = config.photon;
  const line = process.env.PHOTON_SENDER_ID;
  if (
    !projectId ||
    (spaceId && spaceId !== p.spaceId) ||
    (line && line !== p.senderId)
  )
    return;
  return digest(
    JSON.stringify([projectId, p.spaceId, p.personId, p.senderId, mock]),
  );
}

export function canScheduleFromWeb(db: DB) {
  return !!process.env.APP_TOKEN?.trim() &&
    process.env.KUEBIKO_WEB_REMINDERS === "1" &&
    process.env.KUEBIKO_REMINDERS === "1" &&
    !config.photon.mock && !!config.photon.apiKey && !!pairing(db);
}

// Only the authenticated chat route supplies a fresh console message ID.
// Check that the user's original text is still the latest console turn.
function webReminderRequest(db: DB, context: Context, text: string, now: number) {
  const id = context.webReminderId;
  if (context.by !== "web" || !id || !/^web_[a-f0-9]{12}$/.test(id) ||
      !canScheduleFromWeb(db)) return;
  const message = db.messages.findLast(m => m.channel === "console");
  if (!message || message.id !== id || message.direction !== "in" ||
      message.privateKind || message.failed || message.text !== text.trim() ||
      db.messages.some(m => m !== message && m.id === id)) return;
  const sent = Date.parse(message.at);
  if (sent <= now && now - sent < 300_000)
    return { source: digest("console:" + id), sent };
}

const timestamp = z.iso.datetime({ offset: true });
const pacific = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  dateStyle: "medium",
  timeStyle: "long",
});
const clarifyTime = "What should I remind you about, and how long from now?";
const timedReminder =
  /^remind +me +in +([1-9]\d*) +(minute|hour|day)s? +to +(.+)$/i;
const reminderRequest =
  /^(?:(?:i (?:need|want|would like)|i'd like) to )?(?:(?:remind|ping|nudge|notify|alert) me|(?:set(?: up)?|send|give) (?:me )?(?:a |an )?(?:(?:recurring|repeating|daily|weekly|monthly|hourly) )?reminders?(?: for me)?|give me a heads[ -]up)\b/i;
const singleLine = (s: string) =>
  s.length > 0 && s.length <= 500 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(s);

// Compare the signed request's identity, timestamp and original words. The
// planner's proposed command is never evidence of who requested a reminder.
export function matchesInbound(
  db: DB,
  original: string,
  { photonId, sentAt }: Context,
) {
  const pin = db.photonSpace;
  if (!photonId || !pin) return false;
  const matches = db.messages.filter((m) => m.id === photonId);
  if (matches.length !== 1) return false;
  const message = matches[0];
  const origin = message.photonOrigin;
  return (
    message.direction === "in" &&
    message.channel === "photon" &&
    !message.mocked &&
    !message.failed &&
    message.text === original.trim() &&
    !!origin &&
    origin.sentAt === sentAt &&
    origin.personId === pin.personId &&
    origin.senderId === pin.senderId &&
    origin.spaceId === pin.spaceId &&
    origin.projectId === config.photon.projectId
  );
}

export async function handleTaskText(
  text: string,
  context: Context,
): Promise<string | undefined> {
  const list = requestedList(text);
  if (list) return runTaskCommand(list, context, text);
  const bulk = cancelGroup(text, context);
  if (bulk !== undefined) return bulk;
  const earlier = earlierItems.test(requestAfterCourtesy(text));
  const history = requestedReminderHistory(text);
  if (history && !earlier)
    return reminderHistory(text, context, history);
  if (context.by === "photon" && context.photonId && !config.photon.mock) {
    if (earlier) {
      const reply = earlierReminders(text, context);
      if (reply !== undefined) return reply;
      // “My past reminders” can stand alone. Never use a mismatched reply
      // link or a vague “the others” to open the archive.
      if (history && context.parentMessageId === undefined && /\bmy\b/i.test(text))
        return reminderHistory(text, context, history);
    }
    const continuation = reminderTurn(text, context);
    if (continuation !== undefined) return continuation;
  }
  const command = text.trim().replace(/^please +/i, "");
  // Parse all timing constraints together before accepting an initial delay.
  // Unresolved requests can use the agent's structured scheduling tool.
  const request = reminderOpening(text);
  const parts = scheduleParts(request);
  if (parts) return runTaskCommand("", context, text, parts);
  if (
    recurringReminder(request) ||
    (timedReminder.test(command) &&
      unsafeRequest.test(command.replaceAll("’", "'")))
  )
    return;
  // Preserve the user's exact title in a direct command. For ordinary
  // phrasing, normalize one reminder request and verify the original text.
  if (!timedReminder.test(command)) {
    const normalized = intent(
      reminderRequest.test(phrasing(request) ?? "") ? request : text,
    );
    if (
      normalized &&
      (timedReminder.test(normalized) || normalized === "My reminders")
    )
      return runTaskCommand(normalized, context, text);
  }
  return runTaskCommand(command, context, text);
}

type TaskWrite = { number: number; item: Task; owner?: string };
const unverifiedTask =
  "I couldn’t verify the change. Please check your task list before trying again.";

// An unambiguous task change needs only the user's own words. This path
// stays available if the planner is unavailable and cannot touch reminders.
export function handleTaskChange(text: string, context: Context) {
  if (taskCompletionTitle(text)) return runTaskCommand(text.trim(), context, text);
  const command = intent(text);
  if (!command || !/^(?:Add task |Complete task )/.test(command)) return;
  if (/^Add task (?:(?:do )?(?:it|that|this)|those|them|these)$/i.test(command))
    return "What should I add to your task list?";
  return runTaskCommand(command, context, text);
}

// A direct statement about one activity, never a quote, question, conditional
// or reference to a pending reminder or calendar conversation.
function taskCompletionTitle(raw: string) {
  if (!singleLine(raw) || /[?？"“”‘\p{Cf}]/u.test(raw)) return;
  const text = titleKey(raw.normalize("NFC")).replace(/^please /, "");
  const title =
    /^(?:(?:i'm |i am )?done with |(?:complete|finish|check off) (?:my )?task )(.+)$/.exec(text)?.[1] ??
    /^mark (?:my )?task (.+?) (?:as )?(?:done|finished|complete)$/.exec(text)?.[1];
  if (
    !title ||
    unsafeRequest.test(title) ||
    /(?<!\p{L})'|'(?!\p{L})|\b(?:remind(?:er|ers)?|calendar|appointments?|events?|schedule|follow[ -]?ups?|also|then)\b|\band (?:add|complete|mark|finish|cancel|send|remind|book|pay|delete|submit)\b/iu.test(title) ||
    /^(?:it|that|this|those|these|them|all|everything|(?:my |the )?tasks?|task #?\d+|#?\d+)$/.test(title)
  ) return;
  return title;
}

// An exception can occur on either side of the atomic rename. Check the
// committed record in both cases. Only a transient read can be repeated.
function taskReceipt(
  { number, item, owner }: TaskWrite,
  context: Context,
  original: string,
) {
  try {
    let db: Ledger;
    try {
      db = read();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EINTR" && code !== "EAGAIN" && code !== "EBUSY")
        return unverifiedTask;
      db = read();
    }
    const phone = context.by === "photon";
    if (
      phone &&
      (!owner || pairing(db) !== owner || !matchesInbound(db, original, context))
    )
      return unverifiedTask;
    const tasks = db.personal?.tasks;
    const saved = tasks?.[number - 1];
    if (!saved) {
      if (
        !item.done &&
        (tasks || phone) &&
        !tasks?.some((t) => t.source === item.source)
      )
        return "I checked your list and couldn’t find that new task. I haven’t tried to add it again.";
      return unverifiedTask;
    }
    if (
      saved.source !== item.source ||
      saved.owner !== item.owner ||
      saved.createdAt !== item.createdAt ||
      saved.text !== item.text
    )
      return unverifiedTask;
    if (item.done) {
      if (!saved.done) return `I checked your list. Task ${number} is still open.`;
      if (saved.done !== true || saved.completedBy !== item.completedBy)
        return unverifiedTask;
      return `I checked “${saved.text}” off your list.`;
    }
    if (saved.done) return unverifiedTask;
    return `I added “${saved.text}” to your list.`;
  } catch {
    return unverifiedTask;
  }
}

function runTaskCommand(
  command: string,
  context: Context,
  originalText: string,
  parts?: ScheduleParts,
): string | undefined {
  const add = /^add +(?:a +)?task\b[ :]*(.*)$/is.exec(command);
  const list = /^(?:(?:show|list) +)?(?:my +)?(tasks|reminders)[?.!]?$/i.exec(
    command,
  );
  const finish = /^complete +task\b(.*)$/is.exec(command);
  const named = !parts && taskCompletionTitle(originalText);
  const referential = context.by === "photon" && retractsReminder(command);
  const shortStop = context.by === "photon" && !config.photon.mock &&
    /^(?:stop|cancel)[.!]?$/i.test(command);
  const cancel = cancellation(originalText) ?? (referential || shortStop ? {} : undefined);
  const remind = !!parts || /^remind +me\b/i.test(command);
  if (!add && !list && !finish && !named && !remind && !cancel) return;
  const phone = context.by === "photon";
  if (!phone && context.by !== "web")
    return "Use your own chat or paired phone for personal requests.";
  const phoneOnly = "You can view or cancel reminders here. Set new reminders from your paired phone.";
  if (remind && !phone && !context.webReminderId) return phoneOnly;

  let write: TaskWrite | undefined;
  try {
    const reply = update((db: Ledger) => {
      const owner = pairing(db);
      const now = Date.now();
      const { sentAt, photonId } = context;
      if (phone && (!owner || !matchesInbound(db, originalText, context)))
        return "I couldn’t verify that request from your paired phone.";
      const web = (remind || add) && !phone
        ? webReminderRequest(db, context, originalText, now)
        : undefined;
      if (remind && !phone && !web) return phoneOnly;
      const source = phone && photonId ? digest(photonId) : web?.source;
      const sentMs = phone ? Date.parse(sentAt || "") : web?.sent ?? now;
      if (
        phone &&
        (!timestamp.safeParse(sentAt).success ||
          !Number.isFinite(sentMs) ||
          sentMs > now + 5000 ||
          now - sentMs >= 5 * 60_000)
      )
        return "I couldn’t verify the time of that message. Nothing changed.";

      db.personal ??= {
        tasks: [],
        reminders: [],
      };
      const { tasks, reminders } = db.personal;
      const visible = (item: Item) =>
        !phone || !item.owner || item.owner === owner;
      if (list) {
        if (list[1].toLowerCase() === "tasks") {
          const rows = tasks.flatMap((t, i) =>
            visible(t) && !t.done ? [`${i + 1}. ${t.text}`] : [],
          );
          return rows.length
            ? "Open tasks\n" + rows.join("\n")
            : "You’re caught up. No open tasks.";
        }
        return reminderList(reminders, visible, owner, phone);
      }

      if (finish || named) {
        let n: number;
        if (named) {
          if (context.parentMessageId !== undefined)
            return "I left the list unchanged. Check “My tasks” for the current numbers.";
          // Resolve and consume the original message under the same lock.
          // A replay must not pick a different task after the list changes.
          if (source && (db.personal.namedCompletions?.includes(source) ||
              tasks.some(t => t.completedBy === source)))
            return "I already handled that request.";
          // Include completed matches so a reused title requires a stable number.
          const matches = tasks.flatMap((t, i) =>
            visible(t) && titleKey(t.text.normalize("NFC")) === named ? [i + 1] : [],
          );
          if (!matches.length) return "I couldn’t match that title. Check “My tasks” for the task number.";
          if (source) (db.personal.namedCompletions ??= []).push(source);
          if (matches.length > 1) {
            const open = matches.filter(number => !tasks[number - 1].done);
            if (!open.length) return "Those tasks are already checked off.";
            return "That title was used more than once. Choose an open task by number.\n" +
              open.slice(0, 10).map(number => "Complete task " + number).join("\n");
          }
          n = matches[0];
        } else {
          n = Number(/^ +#?([1-9]\d*)[.!]?$/.exec(finish![1])?.[1]);
        }
        const item = tasks[n - 1];
        if (!item || !visible(item)) return "Which task did you finish?";
        if (sentMs < item.createdAt)
          return "I got that message before this task was added, so I left it alone.";
        if (item.done) return `“${item.text}” is already checked off.`;
        item.done = true;
        item.completedBy = source ?? randomUUID();
        write = { number: n, item: { ...item }, owner };
        return;
      }

      if (cancel) {
        // Resolve against this locked snapshot only. A replay after another
        // cancellation must never turn an ambiguous title into a unique one.
        if (source && db.personal.cancellations?.includes(source))
          return "I already handled that request.";
        let scoped: number | undefined;
        if (phone && (shortStop || referential || context.parentMessageId !== undefined)) {
          const alert = recentAlert(db, context, reminders, sentMs, now);
          if (shortStop && alert === undefined) return;
          const parent = alert ?? previousReminder(db, context, reminders, sentMs, now);
          if (parent) scoped = parent;
          else {
            const turn = previousPhoneReply(db, context, sentMs, now);
            const listed =
              turn &&
              (requestedList(turn.request.text) ?? intent(turn.request.text)) === "My reminders" &&
              turn.reply.text === reminderList(reminders, visible, owner, true) &&
              reminders.every(r => !visible(r) || r.createdAt <= Date.parse(turn.reply.at));
            if (
              !listed ||
              (referential &&
                !/\b(?:cancel|delete|stop|remove)\b/i.test(command))
            ) {
              // Leave unrelated, unthreaded replies to their original handler.
              if (
                parent === undefined &&
                context.parentMessageId === undefined &&
                !/^(?:Reminders|You have one reminder[.])\n/.test(
                  db.messages.filter((m) => m.channel === "photon").at(-2)?.text ?? "",
                )
              )
                return;
              if (source) (db.personal.cancellations ??= []).push(source);
              return "Which reminder did you mean? I left them all in place.";
            }
          }
        }
        if (source) (db.personal.cancellations ??= []).push(source);
        const matches = (
          cancel.number !== undefined
            ? reminders.flatMap((r, i) =>
                visible(r) && i + 1 === cancel.number ? [i + 1] : [],
              )
            : cancelChoices(reminders, visible, cancel.title)
        ).filter(
          (n) =>
            (!scoped || scoped === n) &&
            (cancel.recurring === undefined ||
              !!reminders[n - 1].repeat === cancel.recurring),
        );
        if (!matches.length) {
          const pending = reminders.filter(
            r => visible(r) && (r.status === "scheduled" || r.status === "unconfirmed"),
          );
          if (!pending.length) return "You have no pending reminders.";
          if (pending.every(r => r.status === "unconfirmed"))
            return "I couldn’t confirm delivery. I can’t take back a message already on its way.";
          return "I couldn’t find a pending reminder that matches. I left the others alone.";
        }
        if (matches.length > 1) {
          const reply = cancelQuestion(reminders, matches);
          if (phone && source && matches.every(n => reminders[n-1].owner === owner))
            db.personal.choice = remainingChoice(reminders, matches, source, reply, sentMs+300_000);
          return reply;
        }
        const [n] = matches;
        const r = reminders[n - 1];
        if (sentMs < r.createdAt)
          return "I got that message before this reminder was set, so I left it alone.";
        if (r.status === "canceled")
          return "That reminder is already canceled.";
        if (r.status === "expired") return "That reminder has already ended.";
        if (r.status === "unconfirmed" && r.repeat) {
          r.status = "canceled";
          return "I canceled future reminders. The current one may already be on its way.";
        }
        if (r.status === "unconfirmed")
          return `Delivery of reminder ${n} is unconfirmed. I can’t cancel it or send it again.`;
        if (r.status === "accepted")
          return "I already sent that reminder.";
        r.status = "canceled";
        return cancellationReceipt(r.text, !!r.repeat);
      }

      if (add) {
        const title = add[1].trim();
        if (!singleLine(title))
          return "What should I add to your list? A single line under 500 characters works best.";
        const previous = source && tasks.find((t) => t.source === source);
        if (previous)
          return previous.owner === owner && previous.text === title
            ? "I already recorded that task."
            : unverifiedTask;
        const item = {
          text: title,
          owner,
          source: source ?? randomUUID(),
          createdAt: now,
        };
        tasks.push(item);
        write = { number: tasks.length, item: { ...item }, owner };
        return;
      }

      if (!source || !owner) return "Set reminders from your paired phone.";
      if (reminders.some((r) => r.source === source))
        return "I already handled that reminder request.";
      const match = timedReminder.exec(command);
      const plan =
        parts ??
        (match && {
          title: match[3].trim(),
          start: match[1] + " " + match[2],
          repeat: "",
          end: "",
        });
      if (!plan || !singleLine(plan.title)) return clarifyTime;
      const ambiguity = clarifySchedule(originalText, plan.title);
      if (ambiguity) return ambiguity;
      return storeReminder(reminders, owner, source, plan, sentMs, now, !!web);
    });
    if (!write) return reply;
  } catch {
    if (!write)
      return "I couldn’t open your list. Please check it before trying again.";
  }
  return taskReceipt(write, context, originalText);
}

function storeReminder(
  reminders: Reminder[],
  owner: string,
  source: string,
  plan: ScheduleParts,
  sentMs: number,
  now: number,
  fromWeb = false,
) {
  if (timeInActivity(plan.title))
    return "I found more than one time. Please send each reminder separately. I haven’t scheduled anything.";
  const schedule = computeSchedule(plan, sentMs);
  if (!schedule)
    return plan.repeat
      ? "When should the reminders start, how often should they repeat, and when should they stop? I haven’t set anything yet."
      : "What time should I remind you? Please include AM or PM for a clock time.";
  const { due, repeat } = schedule;
  if (due <= now) return "That time has already passed. No reminder was set.";
  const item: Reminder = {
    // A second sentence can supply the cadence. Its sentence separator
    // belongs to the request, not to the activity in every notification.
    text: repeat ? plan.title.replace(/[?!.,]+$/, "").trim() : plan.title,
    createdAt: now,
    owner,
    source,
    due,
    repeat,
    status: "scheduled",
  };
  if (!item.text) return clarifyTime;
  reminders.push(item);
  return reminderReceipt(item, fromWeb);
}

function reminderList(
  reminders: Reminder[],
  visible: (item: Item) => boolean,
  owner?: string,
  phone = false,
) {
  const rows = reminders.flatMap((r, i) => {
    if (!visible(r) || (r.status !== "scheduled" && r.status !== "unconfirmed"))
      return [];
    const detail =
      r.status === "unconfirmed"
        ? "Delivery unconfirmed. I won’t retry automatically." +
          (r.repeat ? " Repeats stopped." : "")
        : r.owner !== owner
          ? "Phone pairing changed."
          : reminderTiming(r);
    return [`${i + 1}. ${r.text} · ${detail}`];
  });
  // Storage numbers never get reassigned. A sole item needs no number,
  // and renumbering it to 1 could point a later cancellation at another row.
  if (phone && rows.length === 1)
    return "You have one reminder.\n" + rows[0].replace(/^\d+\. /, "");
  return rows.length
    ? "Reminders\n" + rows.join("\n")
    : "You have no pending reminders.";
}

const earlierItems =
  /^(?:what (?:were|are|happened to)|where are|show me) (?:the |my |those )?(?:others|(?:other|previous|past|earlier)(?: (?:one|two|three|four|five|\d+))?(?: (?:ones|items|reminders))?)(?: on (?:my|the) list)?[?!.]*$/i;

// Read the ledger, not past chat turns. A series is one reminder even if
// several alerts were sent. Creation times distinguish repeated requests
// with the same title, and never double as cancellation numbers.
function reminderHistory(
  text: string,
  ctx: Context,
  scope: NonNullable<ReturnType<typeof requestedReminderHistory>>,
) {
  if (ctx.by !== "photon" || config.photon.mock)
    return "You can check your reminder history from your paired phone.";
  const db: Ledger = read();
  const owner = pairing(db);
  const request = db.messages.findLast((m) => m.channel === "photon");
  const sent = Date.parse(ctx.sentAt ?? "");
  const age = Date.now() - sent;
  if (
    !owner ||
    !request ||
    request.id !== ctx.photonId ||
    request.privateKind ||
    !matchesInbound(db, text, ctx) ||
    !timestamp.safeParse(ctx.sentAt).success ||
    !(age >= -5000 && age < 300_000)
  )
    return "I couldn’t verify that request from your paired phone.";

  const items = (db.personal?.reminders ?? []).filter((r) => {
    if (r.owner !== owner || r.createdAt > sent) return false;
    if (scope === "canceled") return r.status === "canceled";
    return scope === "all" || r.status !== "scheduled";
  });
  if (!items.length)
    return scope === "all"
      ? "I don’t have any reminders on record for this phone."
      : `You have no ${scope} reminders.`;

  const active = items.filter((r) => r.status === "scheduled").length;
  const summary =
    scope === "all"
      ? `${items.length} total, ${active} active`
      : `${items.length} ${scope}`;
  const rows = items.map((r) => {
    if (r.status === "scheduled")
      return `• Active · ${r.text} · next ${reminderTiming(r)}`;
    const state = {
      accepted: "Sent",
      canceled: "Canceled",
      expired: "Expired",
      unconfirmed: "Delivery unconfirmed",
    }[r.status];
    const repeat = r.repeat ? " · " + repeatLabel(r.repeat.label) : "";
    return `• ${state} · ${r.text}${repeat} · set ${pacific.format(r.createdAt)}`;
  });
  return [`Reminder history · ${summary}`, ...rows].join("\n");
}

// A model may choose what to read, never a write command or a recipient.
// Deliver the owner's verified rows directly, without another model call.
export function readOrganizer(text: string, ctx: Context, scope: string, count: string) {
  const phone = ctx.by === "photon";
  const db: Ledger = read();
  const owner = pairing(db);
  const sent = Date.parse(ctx.sentAt ?? "");
  const now = Date.now();
  const request = db.messages.findLast(m => m.channel === "photon");
  if (phone && (!owner || !request || request.id !== ctx.photonId || request.privateKind ||
      !matchesInbound(db, text, ctx) || !timestamp.safeParse(ctx.sentAt).success ||
      !(sent <= now + 5000 && now - sent < 300_000)))
    return "I couldn’t verify that request from your paired phone.";
  if (scope === "open_tasks" || scope === "active_reminders")
    return runTaskCommand(scope === "open_tasks" ? "My tasks" : "My reminders", ctx, text);
  if (!phone) return "I can show reminder history on your paired phone.";
  if (scope === "all_reminders" && /\breminders?\b/i.test(text))
    return reminderHistory(text, ctx, "all");
  const turn = previousPhoneReply(db, ctx, sent, now);
  if (scope !== "first_reminders" || !turn || !/^(?:Reminders|You have one reminder\.)\n/.test(turn.reply.text))
    return "Which list do you mean?";
  // Use the original ledger order even when there are newer cancellations.
  const n = Number(count);
  const number = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"][n];
  if (!Number.isInteger(n) || n < 1 || n > 20 ||
      !new RegExp("\\b(?:" + n + "|" + (number || n) + ")\\b", "i").test(text))
    return "How many of the earliest reminders should I show?";
  const rows = (db.personal?.reminders ?? []).filter(r => r.owner === owner && r.createdAt <= sent).slice(0,n);
  const state = { accepted:"Sent", canceled:"Canceled", expired:"Expired", scheduled:"Active", unconfirmed:"Delivery unconfirmed" };
  return ["Reminder history · First " + rows.length, ...rows.map(r =>
    "• " + state[r.status] + " · " + r.text + " · set " + pacific.format(r.createdAt))].join("\n");
}

// An "other items" question has no authority to change anything. Only use
// the same person's recent, verified list. Don't search unrelated history.
function earlierReminders(text: string, ctx: Context) {
  const db: Ledger = read();
  const owner = pairing(db);
  const now = Date.now();
  const sent = Date.parse(ctx.sentAt ?? "");
  const turn = previousPhoneReply(db, ctx, sent, now);
  if (!owner || !turn || !matchesInbound(db, text, ctx) || now - sent >= 300_000) return;
  const reminders = db.personal?.reminders ?? [];
  const visible = (r: Item) => !r.owner || r.owner === owner;
  const earlier = reminders.filter(r => r.owner === owner && r.createdAt <= sent &&
    (r.status === "accepted" || r.status === "expired" || r.status === "canceled"));
  const summary = earlier.length
    ? "Earlier reminders" + (earlier.length > 5 ? " (last five)" : "") + "\n" +
      earlier.slice(-5).map(r => {
        const state = r.status === "accepted" ? "Sent" : r.status === "canceled" ? "Canceled" : "Expired";
        return "• " + state + " · " + r.text.slice(0, 160);
      }).join("\n") + "\nNone of these are active."
    : "There aren’t any earlier reminders on this phone.";
  if (requestedList(turn.request.text) === "My reminders" &&
      turn.reply.text === reminderList(reminders, visible, owner, true)) return summary;
  if (earlierItems.test(requestAfterCourtesy(turn.request.text)) && turn.reply.text === summary) return summary;
}

function cancelChoices(
  reminders: Reminder[],
  visible: (item: Reminder) => boolean,
  title?: string,
) {
  return reminders.flatMap((r, i) =>
    visible(r) &&
    (r.status === "scheduled" || (r.repeat && r.status === "unconfirmed")) &&
    (!title || sameActivity(r.text, title))
      ? [i + 1]
      : [],
  );
}

// These short replies are only actionable after an authenticated receipt.
// An extra instruction or a conditional clause invalidates the entire reply.
function retractsReminder(raw: string) {
  const reply = phrasing(requestAfterCourtesy(raw))
    ?.toLowerCase()
    .replace(/^(?:actually|wait|on second thought|oops)[,.!]? +/, "")
    .replace(/^(?:please|nvm|never ?mind),? +/, "")
    .replace(/[,!.]? +(?:please|thanks|thank you|nvm|never ?mind)$/, "");
  return (
    !!reply &&
    /^(?:nvm|never ?mind|(?:cancel|stop|remove|delete|scratch|forget|undo) (?:it|that|that one|this one))$/.test(
      reply,
    )
  );
}

// A complete activity can be named as an action or a gerund. Require the
// same object and qualifiers. Never use substring or approximate matching.
function sameActivity(title: string, answer: string) {
  const full = titleKey(title);
  if (full === answer) return true;
  const parse = (s: string) => /^(\p{L}+) (?:(?:the|my) )?(.+)$/u.exec(s);
  const a = parse(full),
    b = parse(answer);
  if (!a || !b || a[2] !== b[2]) return false;
  const gerund = (verb: string) => verb.replace(/([^e])e$/, "$1") + "ing";
  return a[1] === b[1] || gerund(a[1]) === b[1] || gerund(b[1]) === a[1];
}

const oldCancelPrompt =
  "I haven’t changed your list. Which task or reminder did you mean?";
function namedChoice(raw: string) {
  const answer = phrasing(raw);
  if (
    !answer ||
    unsafeRequest.test(answer) ||
    /\b(?:and|then|also|cancel|stop|keep|actually|instead|never|nvm|first|second|third|last)\b/i.test(
      answer,
    )
  )
    return;
  const title = answer
    .replace(
      /^(?:the |my )?(?:one (?:about|to|for) |reminder (?:about|to|for) )?/i,
      "",
    )
    .replace(/ (?:one|reminder)$/i, "");
  return titleKey(title) || undefined;
}
function cancelQuestion(reminders: Reminder[], matches: number[]) {
  return (
    "Which reminder should I cancel?\n" +
    matches
      .map((n) => {
        const r = reminders[n - 1];
        return `${n}. ${r.text} · ${reminderTiming(r)}`;
      })
      .join("\n")
  );
}

function legacyReceipt(item: Reminder, number: number) {
  return item.repeat
    ? `I’ll remind you to ${item.text}. ${scheduleLabel(item)}.`
    : `Reminder ${number} set for ${pacific.format(item.due)}. ${item.text}`;
}

export function clarifySchedule(
  raw: string,
  title: string,
): string | undefined {
  if (
    /\b(?:make (?:that|it) (?=\d|\w+ (?:minutes?|hours?|days?))|i meant|change (?:that|it) to)\b|[.,!?—] +(?:actually|wait|sorry|correction)\b/i.test(
      raw,
    )
  )
    return "Which time should I use? I haven’t set a reminder yet.";
  if (
    /^(?:(?:do|finish|handle|take care of) )?(?:it|this|that|that thing|the same thing)(?: again)?$/i.test(
      titleKey(title),
    ) ||
    /\bto do (?:this|that|it)(?: again)?(?:[.!?]*$| (?:in|at|on|every|tomorrow|today)\b)/i.test(
      raw,
    )
  )
    return "What should I remind you to do? I haven’t set anything yet.";
}

// Validate both signed turns and the single accepted, directly linked reply
// between them. The caller still checks its exact question or receipt.
export function previousPhoneReply(
  db: Ledger,
  ctx: Context,
  sent: number,
  now: number,
  afterReminderList = false,
) {
  const log = db.messages.filter((m) => m.channel === "photon");
  const message = log.at(-1);
  const owner = pairing(db);
  if (
    ctx.by !== "photon" ||
    !owner ||
    !message ||
    message.privateKind ||
    message.id !== ctx.photonId ||
    !matchesInbound(db, message.text, ctx) ||
    !timestamp.safeParse(ctx.sentAt).success ||
    sent !== Date.parse(ctx.sentAt!) ||
    sent > now + 5000
  )
    return;

  function verifiedPair(index: -3 | -5) {
    const request = log.at(index),
      reply = log.at(index + 1);
    if (
      !request ||
      request.privateKind ||
      !reply ||
      reply.direction !== "out" ||
      reply.replyTo !== request.id ||
      reply.failed ||
      reply.mocked !== false ||
      !reply.providerId?.trim() ||
      reply.notification ||
      reply.privateKind ||
      reply.callbackOffer ||
      reply.phoneOffer ||
      db.messages.filter((m) => m.providerId === reply.providerId).length !== 1 ||
      !timestamp.safeParse(request.photonOrigin?.sentAt).success ||
      !matchesInbound(db, request.text, {
        photonId: request.id,
        sentAt: request.photonOrigin?.sentAt,
        by: "photon",
      })
    )
      return;
    const at = Date.parse(reply.at);
    const started = Date.parse(request.photonOrigin!.sentAt);
    if (
      Date.parse(request.at) <= at &&
      started <= at + 5000 &&
      now - started < 300_000 &&
      at <= sent &&
      at <= now &&
      now - at < 300_000
    )
      return { request, reply, at, started };
  }

  const last = verifiedPair(-3);
  if (!last) return;
  let turn = last;
  if (afterReminderList) {
    // Only the linked question can be resumed, never a prior receipt,
    // cancellation, or a question selected by searching older messages.
    const asked = verifiedPair(-5);
    if (
      !asked ||
      !ctx.parentMessageId ||
      !reminderAnswer(asked.request.text, asked.reply.text, message.text) ||
      requestedList(last.request.text) !== "My reminders" ||
      last.reply.text !==
        reminderList(
          db.personal?.reminders ?? [],
          (item) => !item.owner || item.owner === owner,
          owner,
          true,
        ) ||
      !(
        asked.started <= asked.at &&
        asked.at <= last.started &&
        asked.at <= Date.parse(last.request.at) &&
        last.started <= last.at &&
        last.at <= Date.parse(message.at)
      )
    )
      return;
    turn = asked;
  }
  const { request, reply } = turn;
  if (ctx.parentMessageId !== undefined && ctx.parentMessageId !== reply.providerId)
    return;
  if (competingDecision(db, now)) return;
  return { request, reply };
}

function competingDecision(db: Ledger, now: number) {
  if (
    db.careDialog ||
    db.runs.some((run) => !run.endedAt) ||
    db.approvals.some((a) => a.status === "pending") ||
    db.messages.some(
      (m) =>
        m.channel === "photon" &&
        m.direction === "out" &&
        !m.failed &&
        ((m.callbackOffer &&
          !m.callbackOffer.closedAt &&
          m.callbackOffer.expiresAt > now) ||
          (m.phoneOffer &&
            !m.phoneOffer.answeredAt &&
            Date.parse(m.at) + 3_600_000 > now)),
    )
  )
    return true;
  const web = current();
  const mail = get<{ draft?: { createdAt: number } }>(
    config.dataDir,
    "mailbox.json",
  )?.draft;
  const contact = get<{ draft?: { created: number } }>(
    config.dataDir,
    "contact-email.json",
  )?.draft;
  return (
    !!(web && active(web.status)) ||
    [mail?.createdAt, contact?.created, db.calReservations?.draft?.when].some(
      (t) => t !== undefined && now - t < 300_000,
    )
  );
}

// Scheduled alerts have no request/reply pair. Match the exact accepted
// occurrence under lock, never its title alone or the size of the list.
// Zero means this looked like an alert, but must not control any workflow.
function recentAlert(
  db: Ledger,
  ctx: Context,
  reminders: Reminder[],
  sent: number,
  now: number,
) {
  const log = db.messages.filter(m => m.channel === "photon");
  const incoming = log.at(-1);
  const alert = log.at(-2);
  if (!alert?.id.startsWith("reminder_") || alert.direction !== "out") return;
  const at = Date.parse(alert.at);
  if (
    config.photon.mock || !incoming || incoming.privateKind ||
    incoming.id !== ctx.photonId || alert.failed || alert.mocked !== false ||
    alert.replyTo || alert.notification || alert.privateKind ||
    alert.callbackOffer || alert.phoneOffer || !alert.providerId?.trim() ||
    (ctx.parentMessageId !== undefined && ctx.parentMessageId !== alert.providerId) ||
    !(at <= sent && at <= now && now - at < 300_000) ||
    db.messages.some(m => m !== alert && (
      m.id === alert.id || m.providerId === alert.providerId ||
      m.id === alert.providerId || m.providerId === alert.id
    )) ||
    competingDecision(db, now)
  ) return 0;
  const matches = reminders.flatMap((r, i) =>
    r.repeat && r.status === "scheduled" && r.owner === pairing(db) &&
    r.lastOccurrence !== undefined && r.createdAt <= r.lastOccurrence &&
    r.lastOccurrence <= at && r.lastOccurrence < r.due &&
    alert.id === "reminder_" + digest(r.source + ":" + r.lastOccurrence) &&
    alert.text === reminderAlert(r.text) ? [i + 1] : [],
  );
  return matches.length === 1 ? matches[0] : 0;
}

// A pronoun must refer to the immediately preceding accepted receipt. Never
// guess from list size, a model-supplied number, or an older thread.
function previousReminder(
  db: Ledger,
  ctx: Context,
  reminders: Reminder[],
  sent: number,
  now: number,
) {
  const request = db.messages.filter((m) => m.channel === "photon").at(-3);
  if (!request) return;
  const source = digest(request.id);
  const matches = reminders.flatMap((r, i) =>
    (r.changedBy ?? r.source) === source ? [i] : [],
  );
  if (!matches.length) return;
  const index = matches[0],
    r = reminders[index];
  const turn = previousPhoneReply(db, ctx, sent, now);
  if (
    matches.length !== 1 ||
    r.owner !== pairing(db) ||
    !turn ||
    !(r.createdAt <= Date.parse(turn.reply.at)) ||
    (!matchesReminderReceipt(r, turn.reply.text) &&
      !(skipRequest(turn.request.text) && turn.reply.text === skippedReceipt(r)) &&
      turn.reply.text !== legacyReceipt(r, index + 1))
  )
    return 0;
  return index + 1;
}

function skipRequest(text: string) {
  return /^(?:(?:skip|cancel) (?:just )?(?:the )?next (?:one|alert|reminder|occurrence)|(?:skip|cancel) (?:just )?(today|tomorrow)'s (?:alert|reminder))$/i
    .exec(phrasing(text) ?? "");
}

function skippedReceipt(r: Reminder) {
  return "I skipped the next alert. " + reminderReceipt(r);
}

function skipNext(r: Reminder, day: string | undefined, sent: number, source: string) {
  const rule = r.repeat;
  const unchanged = "I couldn’t skip that alert. I left the schedule alone.";
  if (!rule) return unchanged;
  if (day) {
    const requested = Math.floor(pacificWall(sent) / civilDay) +
      (day.toLowerCase() === "tomorrow" ? 1 : 0);
    if (Math.floor(pacificWall(r.due) / civilDay) !== requested) return unchanged;
  }
  const next = rule.interval
    ? r.due + rule.interval
    : rule.calendar && nextCalendar(rule.calendar, r.due);
  if (!next || next <= r.due || !Number.isFinite(new Date(next).getTime()))
    return unchanged;
  if (rule.remaining === 1 || (rule.until !== undefined && next > rule.until))
    return "That’s the last alert. To end the series, cancel the reminder.";
  if (rule.remaining !== undefined) rule.remaining--;
  r.due = next;
  r.changedBy = source;
  return skippedReceipt(r);
}

function moveReminder(r: Reminder, value: string, sent: number, now: number, source: string) {
  const unchanged = "I couldn’t move that reminder. I left the schedule alone.";
  const clock = calendarParts(value);
  const minute = !clock?.phrase ? clock?.minute : undefined;
  const interval = /^(?:every|each) /i.test(value) ? durationMs(value) : undefined;
  const rule = r.repeat;
  // An explicit interval can only adjust an interval. A clock edit on a
  // weekday series keeps the days, count, deadline and Pacific wall clock.
  if (interval && !rule?.interval) return unchanged;
  if (rule && !interval && (!rule.calendar || minute === undefined)) return unchanged;
  const changed = minute !== undefined
    ? pacificInstant(Math.floor(pacificWall(r.due) / civilDay) * civilDay, minute)
    : computeSchedule(
        { title: r.text, start: value, repeat: "", end: "" }, sent,
      )?.due;
  if (!changed || changed <= now || (rule?.until !== undefined && changed > rule.until))
    return unchanged;
  if (rule?.calendar && minute !== undefined) {
    rule.calendar.minute = minute;
    rule.label = calendarLabel(rule.label.replace(/ at .+ Pacific$/, ""), minute);
  } else if (rule && interval) {
    rule.interval = interval;
    rule.label = reminderTime(value).toLowerCase();
  }
  r.due = changed;
  r.changedBy = source;
  return reminderReceipt(r);
}

// The recent signed request and the exact delivered question are the
// pending state. Reconstruct them under the same lock as the one change.
// A number in ordinary conversation cannot select from a reminder list.
function reminderTurn(text: string, ctx: Context) {
  const reference = reminderReference(text);
  const question = reminderQuestion(text);
  const skip = skipRequest(text);
  const correction =
    /^(?:actually,? +(?:make (?:it|that) +)?|make (?:it|that) +|change (?:it|that) to +)(.+?)(?: +instead)?[.!]?$/i.exec(
      text,
    );
  const move =
    correction &&
    (durationMs(correction[1]) ||
      calendarParts(correction[1])?.minute !== undefined)
      ? correction
      : undefined;
  const position =
    /^(?:the )?(first|second|third|fourth|fifth|last|\d+)(?: one)?(?:,? please)?[.!]?$/i
      .exec(text)?.[1]
      .toLowerCase();
  const state: Ledger = read();
  const snapshot = state.messages.filter((m) => m.channel === "photon");
  const statement = snapshot.at(-5),
    asked = snapshot.at(-4),
    prior = snapshot.at(-3),
    prompt = snapshot.at(-2);
  const afterReminderList = !!(
    !reference &&
    !question &&
    !move &&
    ctx.parentMessageId &&
    statement &&
    asked?.providerId === ctx.parentMessageId &&
    prior &&
    requestedList(prior.text) === "My reminders" &&
    reminderAnswer(statement.text, asked.text, text)
  );
  // A reply is a selection only if it points at an actual open choice.
  // A stale prompt or an unrelated remark must leave chat in control.
  const selecting =
    prior && prompt && prompt.direction === "out" &&
    Date.now() - Date.parse(prompt.at) < 300_000 &&
    ((prompt.text === oldCancelPrompt && retractsReminder(prior.text)) ||
      prompt.text.startsWith("Which reminder should I cancel?"));
  const candidate = selecting ? namedChoice(text) : undefined;
  const name =
    candidate && state.personal?.reminders.some(
      (r) => (r.status === "scheduled" || (r.repeat && r.status === "unconfirmed")) &&
        sameActivity(r.text, candidate),
    ) ? candidate : undefined;
  if (
    !reference &&
    !name &&
    !question &&
    !move &&
    !skip &&
    !afterReminderList &&
    !(position && selecting && prompt.text.startsWith("Which reminder should I cancel?")) &&
    !(
      prior &&
      prompt &&
      (reminderAnswer(prior.text, prompt.text, text) ||
        (statement &&
          reminderAnswer(prior.text, prompt.text, text, statement.text)))
    )
  )
    return;
  const stale =
    "I couldn’t match that reply to a current reminder. Nothing changed.";
  try {
    return update((db: Ledger) => {
      const owner = pairing(db),
        now = Date.now(),
        sent = Date.parse(ctx.sentAt ?? "");
      if (
        !owner ||
        !ctx.photonId ||
        !matchesInbound(db, text, ctx) ||
        !timestamp.safeParse(ctx.sentAt).success ||
        !(sent <= now + 5000 && now - sent < 300000)
      )
        return stale;
      if (question && !reference) return question;
      const source = digest(ctx.photonId);
      const list = db.personal?.reminders ?? [];
      if (
        list.some((r) => r.source === source || r.changedBy === source) ||
        db.personal?.cancellations?.includes(source)
      )
        return stale;
      if (move || skip) {
        const n = recentAlert(db, ctx, list, sent, now) ??
          previousReminder(db, ctx, list, sent, now);
        if (n === undefined) return;
        if (!n) return stale;
        const r = list[n - 1];
        if (r.status !== "scheduled" || r.due <= now) return stale;
        return skip
          ? skipNext(r, skip[1], sent, source)
          : moveReminder(r, move![1], sent, now, source);
      }
      const turn = previousPhoneReply(db, ctx, sent, now, afterReminderList);
      if (reference && !turn) return reference.fallback;
      if (!turn) return stale;
      const { request, reply } = turn;
      if (reference) {
        const detail = reference.resolve(request.text);
        if (!detail) return reference.fallback;
        if ("question" in detail) return detail.question;
        db.personal ??= { reminders: list, tasks: [] };
        return storeReminder(list, owner, source, detail, sent, now);
      }
      if (name && reply.text === oldCancelPrompt) {
        // Older releases asked a generic question. Only a signed retraction
        // immediately after the same verified receipt can supply the intent.
        const key = digest(request.id);
        if (
          !retractsReminder(request.text) ||
          !db.personal ||
          db.personal.cancellations?.includes(key)
        )
          return stale;
        const previous = {
          ...db,
          messages: db.messages.slice(0, db.messages.indexOf(request) + 1),
        };
        const sentAt = request.photonOrigin!.sentAt;
        const before = previous.messages.filter((m) => m.channel === "photon");
        if (
          db.messages.filter((m) => m.id === before.at(-3)?.id).length !== 1 ||
          db.messages.filter((m) => m.providerId === before.at(-2)?.providerId)
            .length !== 1
        )
          return stale;
        const expected = previousReminder(
          previous,
          { by: "photon", photonId: request.id, sentAt },
          list,
          Date.parse(sentAt),
          now,
        );
        const matches = cancelChoices(list, (r) => r.owner === owner, name);
        (db.personal.cancellations ??= []).push(source, key);
        if (!expected || !matches.includes(expected)) return stale;
        if (matches.length !== 1)
          return "More than one reminder matches. Which time did you mean? I left them alone.";
        return cancelSelected(list[expected - 1]);
      }
      if (
        (position || name) &&
        reply.text.startsWith("Which reminder should I cancel?")
      ) {
        const previous =
          cancellation(request.text) ??
          (retractsReminder(request.text) ? {} : undefined);
        if (
          !previous ||
          !db.personal?.cancellations?.includes(digest(request.id))
        )
          return stale;
        const matches = cancelChoices(
          list,
          (r) =>
            r.owner === owner &&
            (previous.recurring === undefined ||
              !!r.repeat === previous.recurring),
          previous.title,
        );
        if (matches.length < 2 || cancelQuestion(list, matches) !== reply.text)
          return stale;
        const named = name
          ? matches.filter((n) => sameActivity(list[n - 1].text, name))
          : [];
        const n = !position
          ? named.length === 1
            ? named[0]
            : undefined
          : position === "last"
            ? matches.at(-1)
            : /^\d+$/.test(position)
              ? Number(position)
              : matches[
                  ["first", "second", "third", "fourth", "fifth"].indexOf(
                    position,
                  )
                ];
        if (!n || !matches.includes(n))
          return "That wasn’t one of the reminders I listed. I left them alone.";
        const r = list[n - 1];
        if (r.createdAt > sent) return stale;
        db.personal.cancellations.push(source);
        const receipt = cancelSelected(r);
        const left = matches.filter(number => number !== n);
        db.personal.choice = remainingChoice(list, left, source, receipt, Date.parse(request.photonOrigin!.sentAt)+300_000);
        return receipt;
      }
      let plan = reminderAnswer(request.text, reply.text, text);
      if (!plan && reminderReference(request.text)) {
        // Recheck both links when a contextual request needed a time or a
        // choice. Only the original user statement can supply the title.
        const previous = {
          ...db,
          messages: db.messages.slice(0, db.messages.indexOf(request) + 1),
        };
        const sentAt = request.photonOrigin!.sentAt;
        const earlier = previousPhoneReply(
          previous,
          { by: "photon", photonId: request.id, sentAt },
          Date.parse(sentAt),
          now,
        );
        if (
          earlier &&
          db.messages.filter(m => m.id === earlier.request.id).length === 1 &&
          db.messages.filter(m => m.providerId === earlier.reply.providerId).length === 1
        )
          plan = reminderAnswer(
            request.text,
            reply.text,
            text,
            earlier.request.text,
          );
      }
      if (
        !plan ||
        !singleLine(plan.title) ||
        list.some((r) => r.source === digest(request.id))
      )
        return stale;
      // A reply supplying only a clock must not shift “tomorrow” across
      // midnight. Relative delays still use the turn that supplied them.
      const original = request.text.toLowerCase();
      const date = /^(today|tomorrow) at /i.exec(plan.start)?.[1].toLowerCase();
      const anchor =
        reply.text.startsWith("What should I remind you about ") ||
        original.includes(plan.start.toLowerCase()) ||
        (date && original.includes(date))
          ? Date.parse(request.photonOrigin!.sentAt)
          : sent;
      db.personal ??= { reminders: list, tasks: [] };
      return storeReminder(list, owner, source, plan, anchor, now);
    });
  } catch {
    return stale;
  }
}

// A continuation authorizes at most the reminders in the delivered choice.
// Each step records the new remaining subset and the digest of its expected
// receipt. A different thread, an edit or an intervening topic breaks the link.
type ReminderChoice = {
  request: string;
  receipt: string;
  until: number;
  targets: { number: number; version: string }[];
};

function remainingChoice(list: Reminder[], numbers: number[], source: string, reply: string, until: number): ReminderChoice {
  return {
    request: source, receipt: digest(reply), until,
    targets: numbers.map(number=>{
      const item=list[number-1];
      return {number, version:item.changedBy ?? item.source};
    }),
  };
}

function cancelGroup(text: string, ctx: Context) {
  const selection = reminderSelection(text);
  if (!selection || ctx.by!=="photon" || config.photon.mock || !ctx.photonId) return;
  const all = selection==="all";
  const snapshot:Ledger=read();
  const last = snapshot.messages.filter(m=>m.channel==="photon").at(-2);
  const active = snapshot.personal?.choice;
  if (!all && (!active || !last || active.receipt!==digest(last.text))) return;
  // The original single-choice path also handles ordinals, titles, and
  // concurrent changes. Continue there for a single number on the first turn.
  if (Array.isArray(selection) && selection.length===1 && last?.text.startsWith("Which reminder should I cancel?")) return;
  const stale="I couldn’t match that to the current reminders. I left them alone.";
  return update((db:Ledger)=>{
    const personal=db.personal;
    const owner=pairing(db), now=Date.now(), sent=Date.parse(ctx.sentAt??"");
    const message=db.messages.findLast(m=>m.channel==="photon");
    const key=digest(ctx.photonId!);
    if (!owner || !message || message.privateKind || message.id!==ctx.photonId ||
        !matchesInbound(db,text,ctx) || !timestamp.safeParse(ctx.sentAt).success ||
        !(sent<=now+5000 && now-sent<300_000) || personal?.cancellations?.includes(key)) return stale;
    if (!personal) return "You have no pending reminders.";
    const list=personal.reminders;
    const current=cancelChoices(list,r=>r.owner===owner);
    const previous = personal.choice;
    const linked = !all || ctx.parentMessageId != null;
    let choices=current;
    if(linked) {
      const turn=previousPhoneReply(db,ctx,sent,now);
      if (!previous || !turn || now>=previous.until || sent>=previous.until ||
          digest(turn.request.id)!==previous.request || digest(turn.reply.text)!==previous.receipt ||
          !personal.cancellations?.includes(previous.request) ||
          previous.targets.some(({number,version})=>{
            const r=list[number-1];
            return !r || !current.includes(number) || version!==(r.changedBy??r.source);
          })) return stale;
      choices=previous.targets.map(t=>t.number);
    }
    if (selection==="leave") {
      delete personal.choice;
      return "I left the remaining reminders as they were.";
    }
    if (!choices.length) return "You have no pending reminders.";
    if (selection==="both" && choices.length!==2) return stale;
    const selected=Array.isArray(selection)?selection:choices;
    if (!selected.length || !selected.every(n=>choices.includes(n)&&list[n-1].createdAt<=sent)) return stale;
    const left=choices.filter(n=>!selected.includes(n));
    const pending=selected.some(n=>list[n-1].status==="unconfirmed");
    const answer=selected.length===1 ? cancelSelected(list[selected[0]-1]) :
      "I canceled "+selected.length+" reminders."+
      (pending?" An alert may already be on the way.":"");
    for(const n of selected) list[n-1].status="canceled";
    const total=current.length-selected.length;
    const receipt=answer+(total===0?" You have no active reminders.":total===1?" One reminder is still active.":" "+total+" reminders are still active.");
    (personal.cancellations??=[]).push(key);
    if(left.length) personal.choice=remainingChoice(list,left,key,receipt,previous!.until);
    else delete personal.choice;
    return receipt;
  });
}

function cancelSelected(r: Reminder) {
  const pending = r.status === "unconfirmed";
  r.status = "canceled";
  return pending
    ? "I canceled future reminders. The current one may already be on its way."
    : cancellationReceipt(r.text, !!r.repeat);
}

function phrasing(raw: string) {
  if (typeof raw !== "string" || !singleLine(raw)) return;
  return raw
    .trim()
    .replaceAll("’", "'")
    .replace(/ +/g, " ")
    .replace(/[.!?]+$/, "")
    .replace(
      /^(?:please )?(?:(?:could|would|can|will) you |i(?:'d like| want) you to )?(?:please )?/i,
      "",
    )
    .replace(/,? (?:please|thanks|thank you)$/i, "");
}

function recurringReminder(raw: string) {
  const text = phrasing(raw);
  return (
    !!text &&
    reminderRequest.test(text) &&
    /\b(?:every|each|recurring|repeat(?:ed|ing)?|daily|nightly|hourly|weekly|monthly|yearly|weekdays|weekends|twice|times|on (?:mon|tues|wednes|thurs|fri|satur|sun)days)\b/i.test(
      text,
    )
  );
}

type ScheduleParts = {
  title: string;
  start: string;
  repeat: string;
  end: string;
};

// Dates use the paired sender's clock. A relative interval is elapsed time,
// whereas a calendar recurrence follows the Pacific wall clock through DST.
function durationMs(raw: string) {
  const value = reminderTime(raw)
    .toLowerCase()
    .replace(/^(?:in|for|after|every|each) +/, "");
  if (/^(?:half an|a half|half) hour$/.test(value)) return 30 * 60_000;
  if (value === "hourly") return 3_600_000;
  const amount =
    /^(?:([a-z]+|[1-9]\d*) *)?(minutes?|mins?|hours?|hrs?|days?|weeks?)$/.exec(
      value,
    );
  if (!amount || (!amount[1] && amount[2].endsWith("s"))) return;
  const count = quantity(amount[1] ?? "one");
  const unit = amount[2][0];
  const ms =
    count *
    (unit === "w" ? 10080 : unit === "d" ? 1440 : unit === "h" ? 60 : 1) *
    60_000;
  if (Number.isSafeInteger(ms) && ms > 0) return ms;
}

function quantity(raw: string) {
  const words: Record<string, number> = {
    a: 1,
    an: 1,
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    six: 6,
    seven: 7,
    eight: 8,
    nine: 9,
    ten: 10,
    eleven: 11,
    twelve: 12,
    fifteen: 15,
    twenty: 20,
    thirty: 30,
    forty: 40,
    fortyfive: 45,
    sixty: 60,
  };
  return words[raw.toLowerCase()] ?? Number(raw);
}

function scheduleLabel(r: Reminder) {
  if (!r.repeat) return pacific.format(r.due);
  const { label, remaining, until } = r.repeat;
  const limit =
    remaining !== undefined
      ? ` · ${remaining} remaining`
      : until !== undefined
        ? " until " + pacific.format(until)
        : " until canceled";
  return `Next on ${pacific.format(r.due)} · ${label}${limit}`;
}

function computeSchedule(
  parts: ScheduleParts,
  anchor: number,
): Pick<Reminder, "due" | "repeat"> | undefined {
  const start = reminderTime(parts.start);
  const repeat = reminderTime(parts.repeat);
  const delay = durationMs(start);
  const calendar = delay ? undefined : calendarSchedule(start, repeat, anchor);
  const interval =
    !calendar &&
    /^(?:every |each |hourly$)/i.test(repeat) &&
    !/^(?:every|each) (?:day|week)$/i.test(repeat)
      ? durationMs(repeat)
      : undefined;
  const due = delay
    ? anchor + delay
    : !start && interval
      ? anchor + interval
      : interval
        ? calendarSchedule(start, "", anchor)?.due
        : calendar?.due;
  if (due === undefined || !Number.isFinite(new Date(due).getTime())) return;
  if (!repeat) return parts.end ? undefined : { due };
  if (!interval && !calendar?.calendar) return;
  const rule: NonNullable<Reminder["repeat"]> = {
    interval,
    calendar: calendar?.calendar,
    label: calendar?.label ?? repeat.toLowerCase(),
  };
  if (parts.end) {
    const end = reminderTime(parts.end).toLowerCase();
    const count =
      /^(?:for )?(?:the next |a total of )?(\d+|[a-z]+) (?:times?|occurrences?|reminders?)(?: total)?$/.exec(
        end,
      );
    if (count) {
      rule.remaining = quantity(count[1]);
      if (!Number.isSafeInteger(rule.remaining) || rule.remaining < 1) return;
    } else {
      const duration = /^for /.test(end)
        ? durationMs(end.replace(/^for (?:the next )?/, ""))
        : undefined;
      const until = /^until (.+)$/.exec(end)?.[1];
      rule.until = duration
        ? anchor + duration
        : until
          ? endTime(until, anchor)
          : undefined;
      if (
        rule.until === undefined ||
        !Number.isFinite(new Date(rule.until).getTime()) ||
        rule.until < due
      )
        return;
    }
  }
  return { due, repeat: rule };
}

const cadence =
  /\b(?:every|each|daily|hourly|weekly|monthly|weekdays|weekends|(?:mon|tues|wednes|thurs|fri|satur|sun)days)\b/i;
const unsafeRequest =
  /[;&`\p{Cf}]|https?:|www\.|\b(?:no|not|never|without|unless|if|instead|ignore|except|but|or|cannot|dont|wont|cant|maybe|pretend|hypothetical)\b|n't\b|(?:\b(?:and|then|also)|[.!?,]) +(?:please +)?(?:cancel|book|submit|send|email|add|delete|pay|text)\b/iu;
const endPattern =
  / (until .+|(?:for )?(?:the next |a total of )?(?:\d+|[a-z]+) (?:times?|occurrences?|reminders?)(?: total)?|for (?:the next )?(?:\d+|[a-z]+) (?:minutes?|hours?|days?|weeks?))$/i;

// Fast path for explicit schedules, in either word order. A richer request
// is left for the planner to separate into grounded spans of the same message.
function scheduleParts(raw: string): ScheduleParts | undefined {
  const request = reminderOpening(raw);
  const text = phrasing(request);
  if (!text || unsafeRequest.test(text)) return;
  const prefix = reminderRequest.exec(text);
  if (!prefix) return;
  const repeating = recurringReminder(request);
  let rest = text
    .slice(prefix[0].length)
    .trim()
    .replace(/,? (?:please|thanks)\d?$/i, "");
  if (!repeating && !timeInActivity(rest)) return;
  let end = repeating ? (endPattern.exec(rest)?.[1] ?? "") : "";
  if (end) rest = rest.slice(0, -end.length).trim().replace(/,$/, "");
  // A second timing clause may follow the activity.
  const trailing =
    /(?:,? +(?:[-–—] +)?(?:and +)?(?:then +)?(?:(?:remind me|repeat) +)?)((?:every|each|daily|weekly|hourly|monthly)\b.+|daily|weekly|hourly|monthly)$/i.exec(
      rest,
    );
  let repeat = cadence.exec(prefix[0])?.[0] ?? "";
  if (trailing && !/\bto\b/i.test(trailing[1])) {
    if (repeat) return;
    repeat = trailing[1].replace(/ (?:after that|from then on)(?: too)?$/i, "");
    rest = rest.slice(0, trailing.index).trim();
  }
  const before = /^(.+?) to (.+)$/i.exec(rest);
  const activity = /^(?:to|about) (.+)$/i.exec(rest);
  if (!before && !activity) return;
  const parts = activity
    ? activityAndTime(activity[1])
    : { title: before![2], start: before![1] };
  const title = parts.title.trim();
  let start = parts.start.trim();
  if (cadence.test(start)) {
    if (repeat) return;
    repeat = start;
    start = "";
  }
  const embeddedEnd = endPattern.exec(repeat);
  if (embeddedEnd) {
    if (end) return;
    end = embeddedEnd[1];
    repeat = repeat.slice(0, embeddedEnd.index).replace(/,$/, "");
  }
  if (
    (!start && !repeat) ||
    repeating !== !!repeat ||
    cadence.test(title) ||
    /\b(?:until|twice|times|then|repeat|remind me)\b/i.test(title)
  )
    return;
  // Keep the exact-title, punctuation-preserving path for direct delays.
  if (!repeat && durationMs(start) && timedReminder.test(request)) return;
  return { title, start, repeat, end };
}

const proposalSchema = z
  .object({
    title: z.string().min(1),
    start: z.string(),
    repeat: z.string(),
    end: z.string(),
  })
  .strict();

// The agent chooses the spans. It cannot supply its own text, turn a one-off
// request into a series, or drop a count, stop condition or later instruction.
export async function handleScheduleTool(
  originalText: string,
  context: Context,
  proposal: Record<string, string>,
): Promise<string | undefined> {
  const parts = proposalSchema.safeParse(proposal).data;
  const text = phrasing(reminderOpening(originalText));
  if (!parts || !text || context.by !== "photon" || unsafeRequest.test(text))
    return;
  const ambiguity = clarifySchedule(originalText, parts.title);
  if (ambiguity) return ambiguity;
  const { groundedReminder } = await import("../autonomy/reminder-plan");
  if (!groundedReminder(originalText, proposal)) return;
  // groundedReminder validates whole source spans and any unconsumed words.
  if (
    cadence.test(parts.title) ||
    cadence.test(parts.start) ||
    endPattern.test(" " + parts.title) ||
    (!parts.repeat &&
      /\b(?:recurring|repeat(?:ed|ing)?|nightly|yearly|twice|times)\b/i.test(
        text,
      ))
  )
    return;
  const direct = scheduleParts(originalText);
  if (
    direct &&
    (titleKey(direct.title) !== titleKey(parts.title) ||
      !!direct.start !== !!parts.start ||
      !!direct.repeat !== !!parts.repeat ||
      !!direct.end !== !!parts.end)
  )
    return;
  if (parts.repeat && !cadence.test(parts.repeat)) return;
  return runTaskCommand("", context, originalText, parts);
}

const titleKey = (value: string) =>
  value
    .trim()
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/ +/g, " ")
    .replace(/[.!?]+$/, "")
    .trim();

// A name must match the whole reminder title. Never infer an appointment,
// task or follow-up action from a bare "cancel" or a partial title.
function cancellation(
  raw: string,
): { number?: number; title?: string; recurring?: boolean } | undefined {
  const text = phrasing(reminderCancellationRequest(raw));
  if (!text) return;
  const request =
    /^(?:cancel|stop(?: sending me)?|remove|delete|drop|clear|get rid of|i no longer need|i don't need) (?:the |my |that |this |those |these )?(?:(recurring|repeating|one[- ]time) )?(.+)$/i.exec(
      text,
    );
  if (!request) return;
  const recurring = request[1] ? !/^one[- ]time$/i.test(request[1]) : undefined;
  const target = request[2]
    .replace(/ anymore$/i, "")
    .replace(/^reminding me (?:about|to) /i, "reminder to ");
  if (
    !target ||
    /[;&\n]|\b(?:and|or|but|unless|if|instead|then|also|not|never|except)\b|n't\b/i.test(
      target,
    )
  )
    return;
  const number = /^reminder (?:number )?#?([1-9]\d*)$/i.exec(target);
  if (number) return { number: Number(number[1]), recurring };
  if (/^reminders?$/i.test(target)) return { recurring };
  const name =
    /^reminders? (?:to|for|about) (.+)$/i.exec(target)?.[1] ??
    /^(.+?) reminders?$/i.exec(target)?.[1] ??
    /^(.+?) one$/i.exec(target)?.[1];
  if (
    !name ||
    !titleKey(name) ||
    /^(?:all|every|another|any|last|next|first|second|third|other)$/i.test(name)
  )
    return;
  return { title: titleKey(name), recurring };
}

// The planner can suggest a command but cannot supply its content or target.
// Derive a single equivalent command independently from the user's request.
function intent(raw: string): string | undefined {
  const list = requestedList(raw);
  if (list) return list;
  const text = phrasing(raw);
  if (!text || recurringReminder(raw)) return;
  if (
    /[;&`]|https?:|www\.|\b(?:no|not|never|without|avoid|stop|unless|if|instead|ignore|except|but|or|then|also|and|cannot|dont|wont|cant)\b|n't\b/i.test(
      text,
    ) ||
    /[.,?!] +(?:please +)?(?:add|complete|mark|finish|cancel|remove|send|remind|ping|book|pay|delete|submit)\b/i.test(
      text,
    )
  )
    return;

  const done =
    /^(?:complete|finish|check off) (?:my )?task #?([1-9]\d*)$/i.exec(text) ??
    /^mark (?:my )?task #?([1-9]\d*) (?:as )?(?:complete|done|finished)$/i.exec(
      text,
    );
  if (done) return "Complete task " + done[1];
  const cancel = cancellation(raw);
  if (cancel?.number) return "Cancel reminder " + cancel.number;
  const add =
    /^(?:add|put) (.+) (?:to|on) my (?:tasks|(?:task|to-?do) list)$/i.exec(
      text,
    ) ?? /^(?:add|create) (?:a )?task[ :]+(.+)$/i.exec(text);
  if (add) return "Add task " + add[1];

  const prefix = reminderRequest.exec(text);
  if (!prefix) return;
  const request = text.slice(prefix[0].length).trim();
  const first = /^(?:in|for) (.+?) to (.+)$/i.exec(request);
  const last = /^to (.+) in (.+)$/i.exec(request);
  const delay = (first?.[1] ?? last?.[2])
    ?.toLowerCase()
    .replace(/^(?:like,?|about|around|roughly) /, "");
  const title = first?.[2] ?? last?.[1];
  if (!delay || !title) return;
  const duration = durationMs(delay);
  if (!duration) return;
  const minutes = duration / 60_000;
  return `Remind me in ${minutes} minutes to ${title}`;
}

export async function handleTaskTool(
  originalText: string,
  context: Context,
  command: string,
): Promise<string | undefined> {
  const requested = intent(originalText);
  if (!requested || requested.toLowerCase() !== intent(command)?.toLowerCase())
    return;
  return runTaskCommand(requested, context, originalText);
}

export async function dispatchDueReminders(
  send: (body: string, id: string) => Promise<boolean>,
  nowMs?: number,
): Promise<number> {
  let count = 0;
  try {
    // Avoid locking or rewriting the shared ledger on idle timer ticks.
    const snapshot: Ledger = read();
    const owner = pairing(snapshot);
    const tick = nowMs ?? Date.now();
    if (!owner || !Number.isFinite(tick)) return 0;
    const due = (r: Reminder) =>
      r.status === "scheduled" && r.owner === owner && r.due <= tick;
    const ready = snapshot.personal?.reminders.filter(due) ?? [];
    for (const { source, due: occurrence } of ready.sort(
      (a, b) => a.due - b.due,
    )) {
      const claim = update((db: Ledger) => {
        const r = db.personal?.reminders.find((item) => item.source === source);
        if (!r || !due(r) || r.due !== occurrence || r.owner !== pairing(db))
          return;
        const end = r.repeat?.until;
        // The timer polls every ten seconds. Permit one late poll at the
        // exact inclusive boundary, never a backlog after the series ends.
        if (end !== undefined &&
            (nowMs ?? Date.now()) > end + (occurrence === end ? 15_000 : 0)) {
          r.status = "expired";
          return;
        }
        // Persist before I/O. On a crash, timeout or ambiguous acknowledgment
        // this stays visible as unconfirmed and is never picked up again.
        r.status = "unconfirmed";
        return {
          text: r.text,
          key: r.repeat ? digest(source + ":" + occurrence) : source,
        };
      });
      if (!claim) continue;
      try {
        if (
          (await send(reminderAlert(claim.text), "reminder_" + claim.key)) !==
          true
        )
          continue;
      } catch {
        continue;
      }
      update((db: Ledger) => {
        const r = db.personal?.reminders.find((item) => item.source === source);
        // An in-flight cancellation or pairing change wins over a late ack.
        if (
          r?.status !== "unconfirmed" ||
          r.due !== occurrence ||
          owner !== pairing(db)
        )
          return;
        r.status = "accepted";
        const rule = r.repeat;
        if (rule) r.lastOccurrence = occurrence;
        if (!rule || (rule.remaining !== undefined && --rule.remaining <= 0))
          return;
        // Advance from the original cadence to one future slot. Even after
        // downtime or a slow provider call there is no backlog of messages.
        const after = Math.max(tick, nowMs ?? Date.now());
        const next = rule.interval
          ? occurrence +
            (Math.floor((after - occurrence) / rule.interval) + 1) *
              rule.interval
          : rule.calendar && nextCalendar(rule.calendar, after);
        if (
          !next ||
          next <= after ||
          !Number.isFinite(new Date(next).getTime()) ||
          (rule.until !== undefined && next > rule.until)
        )
          return;
        r.due = next;
        r.status = "scheduled";
      });
      count++;
    }
    return count;
  } catch {
    // Parsing errors can include fragments of private text.
    throw Error("Could not access the reminder ledger.");
  }
}

// Calendar days are UTC encodings of Pacific civil dates, never delivery
// timestamps. Only pacificInstant converts a wall clock into an instant.
type CalendarRule = { minute: number } & (
  { weekdays: number[] } | { monthDay: number }
);
const civilDay = 86_400_000;
const civilLimit = Date.UTC(10000, 0, 1);
const weekdayNames =
  "Sunday Monday Tuesday Wednesday Thursday Friday Saturday".split(" ");
const monthNames =
  "january february march april may june july august september october november december".split(
    " ",
  );
const pacificParts = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "numeric",
  day: "numeric",
  hour: "numeric",
  minute: "numeric",
  hourCycle: "h23",
});

function pacificWall(ms: number) {
  const p: Record<string, number> = {};
  for (const part of pacificParts.formatToParts(ms))
    if (part.type !== "literal") p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

function pacificInstant(day: number, minute: number) {
  const wall = day + minute * 60_000;
  // Sample both sides of any Pacific transition. Round-tripping rejects
  // spring gaps and trying the earlier offset first selects just one fold.
  for (const probe of [day, day + civilDay]) {
    const instant = wall + (probe - pacificWall(probe));
    if (pacificWall(instant) === wall) return instant;
  }
}

function calendarMatches(rule: CalendarRule, day: number) {
  const date = new Date(day);
  return "monthDay" in rule
    ? date.getUTCDate() === rule.monthDay
    : rule.weekdays.includes(date.getUTCDay());
}

function nextCalendar(rule: CalendarRule, afterMs: number): number | undefined {
  if (
    !(afterMs >= 0 && afterMs < civilLimit) ||
    !Number.isInteger(rule.minute) ||
    rule.minute < 0 ||
    rule.minute >= 1440
  )
    return;
  const today = Math.floor(pacificWall(afterMs) / civilDay) * civilDay;
  // The longest supported interval skips a short month or one DST gap.
  for (
    let day = today;
    day < today + 93 * civilDay && day < civilLimit;
    day += civilDay
  ) {
    if (!calendarMatches(rule, day)) continue;
    const due = pacificInstant(day, rule.minute);
    if (due !== undefined && due > afterMs) return due;
  }
}

function clockMinute(text: string) {
  if (text === "noon") return 720;
  if (text === "midnight") return 0;
  const ampm = /^(0?[1-9]|1[0-2])(?::([0-5]\d))? *([ap])\.?m\.?$/.exec(text);
  if (ampm)
    return (
      (Number(ampm[1]) % 12) * 60 +
      Number(ampm[2] ?? 0) +
      (ampm[3] === "p" ? 720 : 0)
    );
  const clock = /^(00|1[3-9]|2[0-3]):([0-5]\d)$/.exec(text);
  if (clock) return Number(clock[1]) * 60 + Number(clock[2]);
}

function calendarParts(raw: string) {
  const text = raw
    .trim()
    .toLowerCase()
    .replace(/ +/g, " ")
    .replace(/ (?:pacific(?: time)?|pt)$/, "");
  // Accept “at 8 am tomorrow” as well as “tomorrow at 8 am”, but
  // never discard a suffix. The remaining date still has to parse.
  const timeFirst = /^(?:at )?(\d{1,2}(?::\d\d)? *[ap]\.?m\.?|\d\d:\d\d|noon|midnight) (.+)$/.exec(text);
  if (timeFirst) {
    const minute = clockMinute(timeFirst[1]);
    if (minute !== undefined) return { phrase: timeFirst[2], minute };
  }
  const noAt = /^(.+?)(?:,)? (\d{1,2}(?::\d\d)? *[ap]\.?m\.?|\d\d:\d\d|noon|midnight)$/.exec(text);
  if (noAt && !/\bat$/.test(noAt[1])) {
    const minute = clockMinute(noAt[2]);
    if (minute !== undefined) return { phrase: noAt[1], minute };
  }
  const at = /^(?:(.+) )?at (.+)$/.exec(text);
  if (at) {
    const minute = clockMinute(at[2]);
    if (minute === undefined) return;
    return { phrase: at[1]?.replace(/,$/, "") ?? "", minute };
  }
  const minute = clockMinute(text);
  return { phrase: minute === undefined ? text : "", minute };
}

function calendarOrdinal(n: number) {
  const suffix =
    n >= 11 && n <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return String(n) + suffix;
}

function weekdayIndex(name: string) {
  return weekdayNames.findIndex(
    (day) =>
      day.toLowerCase() === name ||
      (/^(?:sun|mon|tue|tues|wed|thu|thur|thurs|fri|sat)$/.test(name) &&
        day.toLowerCase().startsWith(name)),
  );
}

function firstCivilDay(
  spec: string,
  today: number,
  minute: number,
  anchorMs: number,
) {
  const date = new Date(today);
  const passed = (day: number) =>
    day < today ||
    (day === today && (pacificInstant(day, minute) ?? Infinity) <= anchorMs);
  if (!spec || spec === "today" || spec === "tonight") return today;
  if (spec === "tomorrow") return today + civilDay;
  const weekday = weekdayIndex(spec.replace(/^(?:next|this) /, ""));
  if (weekday !== -1) {
    const day = today + ((weekday - date.getUTCDay() + 7) % 7) * civilDay;
    if (spec.startsWith("next ") && day === today) return day + 7 * civilDay;
    if (spec.startsWith("this ") && passed(day)) return;
    return passed(day) ? day + 7 * civilDay : day;
  }
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(spec);
  const named = /^([a-z]+) (\d{1,2})(st|nd|rd|th)?(?:,? (\d{4}))?$/.exec(spec);
  if (!iso && !named) return;
  const month = iso
    ? Number(iso[2]) - 1
    : monthNames.findIndex((name) =>
        name === named![1] ||
        (named![1].length === 3 && name.startsWith(named![1])) ||
        (name === "september" && named![1] === "sept"));
  const n = Number(iso?.[3] ?? named?.[2]);
  if (month < 0 || month > 11 || n < 1 || n > 31) return;
  if (named?.[3] && named[2] + named[3] !== calendarOrdinal(n)) return;
  const year = iso?.[1] ?? named?.[4];
  const first = year ? Number(year) : date.getUTCFullYear();
  // A yearless February 29 can be eight years away across a century.
  for (let y = first; y <= first + (year ? 0 : 8) && y < 10000; y++) {
    const day = Date.UTC(y, month, n);
    if (new Date(day).getUTCDate() === n && !passed(day)) return day;
  }
}

function endTime(until: string, anchor: number) {
  const end = calendarParts(until);
  if (!end || (!end.phrase && end.minute === undefined)) return;
  if (end.minute !== undefined) return calendarSchedule(until, "", anchor)?.due;
  // An inclusive date without a clock covers the whole final Pacific day.
  const today = Math.floor(pacificWall(anchor) / civilDay) * civilDay;
  const day = firstCivilDay(end.phrase, today, 1439, anchor);
  if (day === undefined) return;
  const midnight = pacificInstant(day + civilDay, 0);
  return midnight === undefined ? undefined : midnight - 1;
}

function calendarCadence(text: string, first: number, minute: number) {
  text = text.replace(/^each /, "every ");
  const date = new Date(first);
  const weekly = (weekdays: number[], label: string) => ({
    calendar: { minute, weekdays },
    label,
  });
  if (/^(?:daily|every day)$/.test(text))
    return weekly([0, 1, 2, 3, 4, 5, 6], "every day");
  if (/^(?:weekdays|every weekday)$/.test(text))
    return weekly([1, 2, 3, 4, 5], "every weekday");
  if (/^(?:weekends|every weekend day)$/.test(text))
    return weekly([0, 6], "every Saturday and Sunday");
  if (/^(?:weekly|every week)$/.test(text))
    return weekly(
      [date.getUTCDay()],
      "every " + weekdayNames[date.getUTCDay()],
    );
  const monthly =
    /^(?:monthly|every month)(?: on (?:the )?([1-9]|[12]\d|3[01])(st|nd|rd|th)?)?$/.exec(
      text,
    );
  if (monthly) {
    const monthDay = Number(monthly[1] ?? date.getUTCDate());
    const ordinal = calendarOrdinal(monthDay);
    if (monthly[2] && monthly[1] + monthly[2] !== ordinal) return;
    return {
      calendar: { minute, monthDay },
      label: "every month on the " + ordinal,
    };
  }
  const named = /^(?:(?:weekly|every week) on |every )(.+)$/.exec(text);
  if (!named && !/days$/.test(text)) return;
  const days = (named?.[1] ?? text.replace(/^on /, ""))
    .split(/, (?:and )?| and /)
    .map((day) => weekdayIndex(day.replace(/s$/, "")));
  if (days.includes(-1) || new Set(days).size !== days.length) return;
  return weekly(
    days,
    "every " + days.map((day) => weekdayNames[day]).join(", "),
  );
}

function calendarSchedule(
  start: string,
  repeat: string,
  anchorMs: number,
): { due: number; calendar?: CalendarRule; label?: string } | undefined {
  if (!(anchorMs >= 0 && anchorMs < civilLimit)) return;
  const from = calendarParts(start);
  const cadence = calendarParts(repeat);
  if (
    !from ||
    !cadence ||
    (from.minute === undefined) === (cadence.minute === undefined)
  )
    return;
  const minute = from.minute ?? cadence.minute!;
  const spec = from.phrase.replace(/^(?:starting )?(?:on )?/, "");
  const today = Math.floor(pacificWall(anchorMs) / civilDay) * civilDay;
  const first = firstCivilDay(spec, today, minute, anchorMs);
  if (first === undefined || first >= civilLimit) return;
  if (
    spec === "today" &&
    (pacificInstant(first, minute) ?? Infinity) <= anchorMs
  )
    return;
  if (!repeat.trim()) {
    let due = pacificInstant(first, minute);
    if (!spec && due !== undefined && due <= anchorMs)
      due = pacificInstant(first + civilDay, minute);
    return due !== undefined && due > anchorMs ? { due } : undefined;
  }
  const plan = calendarCadence(cadence.phrase, first, minute);
  if (!plan || (spec && !calendarMatches(plan.calendar, first))) return;
  const boundary = pacificInstant(first, 0);
  if (boundary === undefined) return;
  const due = nextCalendar(plan.calendar, Math.max(anchorMs, boundary - 1));
  if (due === undefined) return;
  return { due, calendar: plan.calendar, label: calendarLabel(plan.label, minute) };
}

function calendarLabel(label: string, minute: number) {
  const h = Math.floor(minute / 60);
  const clock =
    (h % 12 || 12) +
    ":" +
    String(minute % 60).padStart(2, "0") +
    (h >= 12 ? " PM" : " AM");
  return label + " at " + clock + " Pacific";
}
