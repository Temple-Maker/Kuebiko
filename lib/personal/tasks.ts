import { createHash } from "node:crypto";
import { z } from "zod";
import { config } from "../config";
import { read, update, type DB } from "../store";

type Context = { by: string; sentAt?: string; photonId?: string };
type Item = {
  text: string;
  createdAt: number;
  owner?: string;
  source?: string;
};
type Reminder = Item & {
  owner: string;
  source: string;
  due: number;
  status: "scheduled" | "canceled" | "unconfirmed" | "accepted";
};

// Keep this single account's personal list in the existing config.dataDir
// ledger. Its atomic update also serializes changes across host processes.
// Never reuse a number: a repeated "complete task 1" must not affect task 2.
type Ledger = DB & {
  personal?: {
    tasks: (Item & { done?: boolean })[];
    reminders: Reminder[];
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

const timestamp = z.iso.datetime({ offset: true });
const pacific = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  dateStyle: "medium",
  timeStyle: "long",
});
const example = "Try “Remind me in 10 minutes to water the plants”.";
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
  return runTaskCommand(text, context, text);
}

function runTaskCommand(
  text: string,
  context: Context,
  originalText: string,
): string | undefined {
  const command = text.trim().replace(/^please +/i, "");
  const add = /^add +(?:a +)?task\b[ :]*(.*)$/is.exec(command);
  const list = /^(?:(?:show|list) +)?(?:my +)?(tasks|reminders)[?.!]?$/i.exec(
    command,
  );
  const finish = /^(complete +task|cancel +reminder)\b(.*)$/is.exec(command);
  const remind = /^remind +me\b/i.test(command);
  if (!add && !list && !finish && !remind) return;
  const phone = context.by === "photon";
  if (!phone && context.by !== "web")
    return "Use your own chat or paired phone for personal requests.";
  if (remind && !phone)
    return "Set reminders from your paired phone. " + example;

  try {
    return update((db: Ledger) => {
      const owner = pairing(db);
      const now = Date.now();
      const { sentAt, photonId } = context;
      if (phone && (!owner || !matchesInbound(db, originalText, context)))
        return "I couldn’t verify that request from your paired phone.";
      const source = phone && photonId ? digest(photonId) : undefined;
      const sentMs = phone ? Date.parse(sentAt || "") : now;
      if (
        phone &&
        (!timestamp.safeParse(sentAt).success ||
          !Number.isFinite(sentMs) ||
          sentMs > now + 5000)
      )
        return "I couldn’t verify the time of that message. Nothing changed.";

      const { tasks, reminders } = (db.personal ??= {
        tasks: [],
        reminders: [],
      });
      const visible = (item: Item) =>
        !phone || !item.owner || item.owner === owner;
      if (list) {
        if (list[1].toLowerCase() === "tasks") {
          const rows = tasks.flatMap((t, i) =>
            visible(t) && !t.done ? [`${i + 1}. ${t.text}`] : [],
          );
          return rows.length
            ? "Open tasks\n" + rows.join("\n")
            : "No open tasks. Try “Add task return the books”.";
        }
        const rows = reminders.flatMap((r, i) => {
          if (!visible(r) || r.status === "canceled" || r.status === "accepted")
            return [];
          const detail =
            r.status === "unconfirmed"
              ? "Delivery unconfirmed. I won’t retry automatically."
              : r.owner !== owner
                ? "Phone pairing changed."
                : pacific.format(r.due);
          return [`${i + 1}. ${r.text} · ${detail}`];
        });
        return rows.length
          ? "Reminders\n" + rows.join("\n")
          : "No pending reminders.";
      }

      if (finish) {
        const task = /^complete/i.test(finish[1]);
        const n = Number(/^ +#?([1-9]\d*)[.!]?$/.exec(finish[2])?.[1]);
        const item = task ? tasks[n - 1] : reminders[n - 1];
        if (!item || !visible(item))
          return task
            ? "Check the number in “My tasks”."
            : "Check the number in “My reminders”.";
        if (sentMs < item.createdAt)
          return "That message predates the item. Nothing changed.";
        if (task) {
          if (tasks[n - 1].done) return `Task ${n} is already complete.`;
          tasks[n - 1].done = true;
          return `Completed task ${n}.`;
        }
        const r = reminders[n - 1];
        if (r.status === "canceled")
          return `Reminder ${n} is already canceled.`;
        if (r.status === "unconfirmed")
          return `Delivery of reminder ${n} is unconfirmed. I can’t cancel it or send it again.`;
        if (r.status === "accepted")
          return `Reminder ${n} was already sent. I can’t cancel it.`;
        r.status = "canceled";
        return `Canceled reminder ${n}.`;
      }

      if (add) {
        const title = add[1].trim();
        if (!singleLine(title))
          return "Use one line of up to 500 characters. Try “Add task return the books”.";
        if (source && tasks.some((t) => t.source === source))
          return "I already recorded that task.";
        tasks.push({ text: title, owner, source, createdAt: now });
        return `Added task ${tasks.length}. ${title}`;
      }

      if (!source || !owner) return "Set reminders from your paired phone.";
      const match =
        /^remind +me +in +([1-9]\d*) +(minute|hour|day)s? +to +(.+)$/i.exec(
          command,
        );
      if (!match || !singleLine(match[3].trim())) return example;
      if (reminders.some((r) => r.source === source))
        return "I already handled that reminder request.";
      const unit = match[2].toLowerCase();
      const minutes = unit === "day" ? 1440 : unit === "hour" ? 60 : 1;
      const due = sentMs + Number(match[1]) * minutes * 60_000;
      if (!Number.isFinite(new Date(due).getTime())) return example;
      if (due <= now)
        return "That time has already passed. No reminder was set.";
      const title = match[3].trim();
      reminders.push({
        text: title,
        createdAt: now,
        owner,
        source,
        due,
        status: "scheduled",
      });
      return `Reminder ${reminders.length} set for ${pacific.format(due)}. ${title}`;
    });
  } catch {
    return "I couldn’t access your personal list. Check it before trying again.";
  }
}

// The planner can suggest a command but cannot supply its content or target.
// Derive a single equivalent command independently from the user's request.
function intent(raw: string): string | undefined {
  if (typeof raw !== "string" || !singleLine(raw)) return;
  const text = raw
    .trim()
    .replaceAll("’", "'")
    .replace(/ +/g, " ")
    .replace(/[.!?]+$/, "")
    .replace(/^(?:please )?(?:(?:could|would|can|will) you )?(?:please )?/i, "")
    .replace(/,? please$/i, "");
  if (
    /[;&`]|https?:|www\.|\b(?:no|not|never|without|avoid|stop|unless|if|instead|ignore|except|but|or|then|also|and|cannot|dont|wont|cant)\b|n't\b/i.test(
      text,
    ) ||
    /[.,?!] +(?:please +)?(?:add|complete|mark|finish|cancel|remove|send|remind|ping|book|pay|delete|submit)\b/i.test(
      text,
    )
  )
    return;

  const list =
    /^(?:(?:show|list|read)(?: me)? |what are |do i have any )?(?:my )?(tasks|reminders)$/i.exec(
      text,
    );
  if (list) return "My " + list[1].toLowerCase();
  if (/^what(?:'s| is) on my (?:task|to-?do) list$/i.test(text))
    return "My tasks";
  const done =
    /^(?:complete|finish|check off) (?:my )?task #?([1-9]\d*)$/i.exec(text) ??
    /^mark (?:my )?task #?([1-9]\d*) (?:as )?(?:complete|done|finished)$/i.exec(
      text,
    );
  if (done) return "Complete task " + done[1];
  const cancel =
    /^(?:cancel|remove|delete) (?:my )?reminder #?([1-9]\d*)$/i.exec(text);
  if (cancel) return "Cancel reminder " + cancel[1];
  const add =
    /^(?:add|put) (.+) (?:to|on) my (?:tasks|(?:task|to-?do) list)$/i.exec(
      text,
    ) ?? /^(?:add|create) (?:a )?task[ :]+(.+)$/i.exec(text);
  if (add) return "Add task " + add[1];

  const request =
    /^(?:(?:remind|ping|nudge|notify) me|set a reminder(?: for me)?) (.+)$/i.exec(
      text,
    )?.[1];
  if (!request) return;
  const first = /^(?:in|for) (.+?) to (.+)$/i.exec(request);
  const last = /^to (.+) in (.+)$/i.exec(request);
  const delay = (first?.[1] ?? last?.[2])?.toLowerCase();
  const title = first?.[2] ?? last?.[1];
  if (!delay || !title) return;
  const words: Record<string, number> = {
    a: 1,
    an: 1,
    one: 1,
    two: 2,
    three: 3,
    four: 4,
    five: 5,
    ten: 10,
    fifteen: 15,
    twenty: 20,
    thirty: 30,
    sixty: 60,
  };
  const amount = /^([a-z]+|[1-9]\d*) (minutes?|mins?|hours?|hrs?|days?)$/.exec(
    delay,
  );
  let minutes: number;
  if (/^(?:half an|a half) hour$/.test(delay)) minutes = 30;
  else if (amount) {
    const count = words[amount[1]] ?? Number(amount[1]);
    minutes =
      count * (amount[2][0] === "h" ? 60 : amount[2][0] === "d" ? 1440 : 1);
  } else return;
  if (!Number.isSafeInteger(minutes) || minutes <= 0) return;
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
  nowMs = Date.now(),
): Promise<number> {
  let count = 0;
  try {
    // Avoid locking or rewriting the shared ledger on idle timer ticks.
    const snapshot: Ledger = read();
    const owner = pairing(snapshot);
    if (!owner || !Number.isFinite(nowMs)) return 0;
    const due = (r: Reminder) =>
      r.status === "scheduled" && r.owner === owner && r.due <= nowMs;
    const ready = snapshot.personal?.reminders.filter(due) ?? [];
    for (const { source } of ready.sort((a, b) => a.due - b.due)) {
      const claim = update((db: Ledger) => {
        const r = db.personal?.reminders.find((item) => item.source === source);
        if (!r || !due(r) || r.owner !== pairing(db)) return;
        // Persist before I/O. On a crash, timeout or ambiguous acknowledgment
        // this stays visible as unconfirmed and is never picked up again.
        r.status = "unconfirmed";
        return r.text;
      });
      if (!claim) continue;
      try {
        if ((await send("Reminder · " + claim, "reminder_" + source)) !== true)
          continue;
      } catch {
        continue;
      }
      update((db: Ledger) => {
        const r = db.personal?.reminders.find((item) => item.source === source);
        if (r?.status === "unconfirmed") r.status = "accepted";
      });
      count++;
    }
    return count;
  } catch {
    // Parsing errors can include fragments of private text.
    throw Error("Could not access the reminder ledger.");
  }
}
