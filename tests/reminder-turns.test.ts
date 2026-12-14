import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { POST as consoleChat } from "@/app/api/chat/route";
import { sendPhoton } from "@/lib/adapters/photon";
import { config } from "@/lib/config";
import { read, update, type DB } from "@/lib/store";
import { dispatchDueReminders, handleTaskText } from "@/lib/personal/tasks";

vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = {
      sendMessage: async () => ({ id: randomUUID(), status: "dispatched" }),
    };
  },
}));

const secret = randomBytes(24);
const pin = { personId: "human", senderId: "agent", spaceId: "direct" };
const projectId = "project";
const clock = Date.parse("2026-12-13T21:00:00Z");
const timers = () =>
  (
    read() as DB & {
      personal?: {
        reminders: {
          text: string;
          due: number;
          status: string;
          repeat?: { label: string };
        }[];
      };
    }
  ).personal?.reminders ?? [];
beforeEach(() => {
  const { dataDir, photon } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reminder-turn-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("OPENAI_API_KEY", "");
  config.dataDir = dir;
  config.photon = {
    mock: false,
    apiKey: "offline",
    projectId,
    spaceId: pin.spaceId,
    webhookSecret: "whsec_" + secret.toString("base64"),
  };
  update((db) => {
    db.photonSpace = pin;
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    Object.assign(config, { dataDir, photon });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

async function message(
  text: string,
  parentMessageId?: string,
  sent = Date.now(),
  messageId = randomUUID(),
) {
  const body = JSON.stringify({
    type: "message.received",
    data: {
      projectId,
      object: {
        id: messageId,
        parentMessageId,
        platform: "imessage",
        createdAt: new Date(sent).toISOString(),
        space: {
          id: pin.spaceId,
          kind: "direct",
          participantIds: [pin.personId, pin.senderId],
        },
        receivedBy: { id: pin.senderId, kind: "agent" },
        sentBy: { id: pin.personId, kind: "human" },
        content: { type: "text", format: "plain", text },
      },
    },
  });
  const id = randomUUID(),
    timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret)
    .update([id, timestamp, body].join("."))
    .digest("base64");
  const response = await POST(
    new Request("https://test.example/api/photon/webhook", {
      method: "POST",
      body,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": "v1," + signature,
      },
    }),
  );
  expect(response.status).toBe(200);
  const result = read().messages.findLast(
    (m) => m.direction === "out" && m.channel === "photon",
  )!;
  expect(result.providerId).toBeTruthy();
  return result;
}

it.each([
  [
    "Hey Florence, can you remind me to check the laundry?",
    "In 15 minutes.",
    "check the laundry",
    clock + 930000,
  ],
  [
    "Can you remind me in 15 minutes?",
    "To turn off the oven.",
    "turn off the oven",
    clock + 900000,
  ],
  [
    "Could you remind me to call the vet tomorrow at 8?",
    "AM.",
    "call the vet",
    Date.parse("2026-12-14T16:00:00Z"),
  ],
  [
    "Hey Florence, could you remind me to water the plants every day?",
    "At 9 am.",
    "water the plants",
    Date.parse("2026-12-14T17:00:00Z"),
  ],
  [
    "Hey Florence, could you remind me to take the bins out tomorrow at 6 pm or 7 pm?",
    "7 pm, please.",
    "take the bins out",
    Date.parse("2026-12-15T03:00:00Z"),
  ],
  [
    "Could you remind me to bring the umbrella?",
    "Tomorrow at 8 am.",
    "bring the umbrella",
    Date.parse("2026-12-14T16:00:00Z"),
  ],
] as const)(
  "fills only the missing detail in %s",
  async (request, answer, text, due) => {
    const question = await message(request);
    expect(question.text).toContain("?");
    expect(timers()).toHaveLength(0);
    vi.setSystemTime(clock + 30000);
    const id = randomUUID();
    const parent = text.includes("oven") ? undefined : question.providerId;
    await message(answer, parent, Date.now(), id);
    await message(answer, parent, Date.now(), id);
    expect(timers()).toMatchObject([{ text, due, status: "scheduled" }]);
    expect(!!timers()[0].repeat).toBe(request.includes("every day"));
  },
);

it.each([
  "stale",
  "other thread",
  "tampered question",
  "unaccepted",
  "late webhook",
  "interruption",
  "switched sender",
  "private answer",
  "duplicated provider ID",
])("rejects a fragment after %s", async (kind) => {
  const q = await message("Could you remind me to bring the umbrella?");
  vi.setSystemTime(clock + (kind === "stale" ? 301000 : 3000));
  if (kind === "interruption") await message("What tasks do I have?");
  update((db) => {
    const prompt = db.messages.at(-1)!;
    if (kind === "tampered question") prompt.text += " Anything else?";
    if (kind === "unaccepted") prompt.failed = true;
    if (kind === "duplicated provider ID")
      db.messages.unshift({ ...prompt, id: "duplicate" });
    if (kind === "switched sender")
      db.messages[0].photonOrigin!.personId = "other";
    if (kind === "private answer") prompt.privateKind = "media";
  });
  await message(
    "In 15 minutes.",
    kind === "other thread" ? "older" : q.providerId,
    kind === "late webhook" ? clock - 1 : Date.now(),
  );
  expect(timers()).toHaveLength(0);
});

it("cancels by displayed position when the reminder numbers have gaps", async () => {
  await message("Remind me in 20 minutes to call the vet");
  await message("Cancel reminder 1");
  await message("Remind me in 30 minutes to stretch");
  await message("Remind me in 40 minutes to look outside");
  const q = await message("Cancel that reminder.");
  expect(q.text).toMatch(/Which reminder/);
  await message("The second one.", q.providerId);
  expect(timers().map((r) => r.status)).toEqual([
    "canceled",
    "scheduled",
    "canceled",
  ]);
});

const library = "I need to return the library books.";
const refer = "Can you remind me about that in 30 minutes?";
const two = "I still need to sort the mail and pack a lunch.";

it("keeps the date supplied just before midnight when the user gives the clock just after", async () => {
  vi.setSystemTime(Date.parse("2026-12-13T23:58:50-08:00"));
  await message(library);
  vi.setSystemTime(Date.parse("2026-12-13T23:59:00-08:00"));
  const q = await message("Remind me about that tomorrow.");
  expect(q.text).toContain("return the library books");
  vi.setSystemTime(Date.parse("2026-12-14T00:01:00-08:00"));
  await message("8 am", q.providerId);
  expect(timers()).toMatchObject([
    {
      text: "return the library books",
      due: Date.parse("2026-12-14T08:00:00-08:00"),
    },
  ]);
});

it.each([true, false])(
  "uses the last signed activity, with a threaded reply %s",
  async (threaded) => {
    const previous = await message(library);
    expect(timers()).toHaveLength(0);
    // Even a different suggestion from Florence cannot replace the title.
    update((db) => {
      db.messages.at(-1)!.text = "How about a reminder to go shopping?";
    });
    vi.setSystemTime(clock + 40_000);
    const id = randomUUID();
    const parent = threaded ? previous.providerId : undefined;
    const receipt = await message(refer, parent, Date.now(), id);
    await message(refer, parent, Date.now(), id);
    expect(receipt.text).toContain("return the library books");
    expect(timers()).toMatchObject([
      {
        text: "return the library books",
        due: clock + 1_840_000,
        status: "scheduled",
      },
    ]);
  },
);

it("asks only for the time and keeps the previous human task through the answer", async () => {
  await message(library);
  const q = await message("Remind me about that.");
  expect(q.text).toBe("When should I remind you to return the library books?");
  expect(timers()).toHaveLength(0);
  vi.setSystemTime(clock + 60_000);
  await message("In half an hour.", q.providerId);
  expect(timers()).toMatchObject([
    { text: "return the library books", due: clock + 1_860_000 },
  ]);
});

it.each([
  ["The second one.", "pack a lunch"],
  ["Sort the mail.", "sort the mail"],
])("waits for an unambiguous choice and accepts %s", async (answer, title) => {
  await message(two);
  const q = await message("Could you remind me to do that in 15 minutes?");
  expect(q.text).toMatch(/sort the mail or pack a lunch\?/);
  expect(timers()).toHaveLength(0);
  vi.setSystemTime(clock + 30_000);
  await message(answer, q.providerId);
  expect(timers()).toMatchObject([{ text: title, due: clock + 900_000 }]);
});

it.each([
  "wrong thread",
  "private",
  "changed sender",
  "failed",
  "unrelated",
  "expired",
  "approval",
  "duplicate source",
  "different channel",
])("cannot borrow an activity after %s", async (kind) => {
  const prev = await message(library);
  if (kind === "unrelated") await message("My reminders");
  update((db) => {
    const original = db.messages[0],
      reply = db.messages[1];
    if (kind === "private") original.privateKind = "media";
    if (kind === "changed sender")
      original.photonOrigin!.personId = "someone-else";
    if (kind === "failed") reply.failed = true;
    if (kind === "approval")
      db.approvals.push({ status: "pending" } as DB["approvals"][number]);
    if (kind === "duplicate source") db.messages.unshift({ ...original });
    if (kind === "different channel") original.channel = "console";
  });
  vi.setSystemTime(clock + (kind === "expired" ? 300_000 : 3000));
  const q = await message(
    refer,
    kind === "wrong thread" ? "stale" : prev.providerId,
  );
  expect(q.text).not.toContain("library books");
  expect(timers()).toHaveLength(0);
});

it.each([
  "replaced activity",
  "expired activity",
  "changed question",
  "private source",
  "wrong parent",
])(
  "validates both exchanges before applying a contextual time after %s",
  async (kind) => {
    await message(library);
    vi.setSystemTime(clock + 120_000);
    const question = await message("Can you remind me about that?");
    expect(question.text).toContain("library books");
    update((db) => {
      if (kind === "replaced activity")
        db.messages[0].text = "I have to take out the trash.";
      if (kind === "changed question")
        db.messages.at(-1)!.text = "When should I remind you?";
      if (kind === "private source") db.messages[0].privateKind = "media";
    });
    vi.setSystemTime(clock + (kind === "expired activity" ? 301_000 : 121_000));
    await message(
      "In 15 minutes.",
      kind === "wrong parent" ? "unrelated" : question.providerId,
    );
    expect(timers()).toHaveLength(0);
  },
);
it("never cancels a changed list or interprets a stray ordinal as authorization", async () => {
  await message("Remind me in 20 minutes to call the vet");
  await message("Remind me in 30 minutes to stretch");
  const q = await message("Cancel that reminder.");
  await message("The second one.", "other");
  await message("The second one.", q.providerId);
  expect(timers().map((r) => r.status)).toEqual(["scheduled", "scheduled"]);
  const list = await message("What’s my list of reminders?");
  await message("The first one.", list.providerId);
  expect(timers().map((r) => r.status)).toEqual(["scheduled", "scheduled"]);
});
it("moves a still pending one-off after a direct correction and sends only at its new time", async () => {
  const receipt = await message("Remind me in 10 minutes to check the dryer.");
  vi.setSystemTime(clock + 30000);
  await message("Actually, 20 minutes instead.", receipt.providerId);
  const send = vi.fn().mockResolvedValue(true);
  expect(await dispatchDueReminders(send, clock + 600000)).toBe(0);
  expect(await dispatchDueReminders(send, clock + 1230000)).toBe(1);
  expect(send).toHaveBeenCalledTimes(1);
});
it("honors a change of mind before the first recurring send", async () => {
  await message(
    "I need to set a reminder to water my plants in like, 2 minutes - remind me every 2 minutes after that too please1",
  );
  expect(timers()[0].repeat).toBeDefined();
  vi.setSystemTime(clock + 10000);
  const r = await message("Actually, cancel it, nevermind.");
  expect(r.text).toMatch(/canceled/);
  expect((await message("What’s my list of reminders?")).text).toMatch(
    /no pending reminders/i,
  );
  expect(await dispatchDueReminders(vi.fn(), clock + 120000)).toBe(0);
});

it("keeps tomorrow when a parent only changes the clock", async () => {
  const receipt = await message(
    "Hey Florence, could you remind me to bring the umbrella tomorrow at 8 am?",
  );
  await message("Actually, 4 pm instead.", receipt.providerId);
  expect(timers()).toMatchObject([
    { text: "bring the umbrella", due: Date.parse("2026-12-15T00:00:00Z") },
  ]);
});

it("preserves the duration limit after a greeting", async () => {
  await message(
    "Hey Florence, could you nudge me to stretch every 20 minutes for an hour?",
  );
  const send = vi.fn().mockResolvedValue(true);
  for (let i = 1; i <= 4; i++)
    await dispatchDueReminders(send, clock + i * 1200000);
  expect(send).toHaveBeenCalledTimes(3);
});

const plants =
  "Can you set a reminder for me to water my plants? Every 2 minutes";
it.each(["0", "1"])(
  "cancels an immediate change of mind without losing another series (rich %s)",
  async (mode) => {
    vi.stubEnv("KUEBIKO_RICH_MESSAGES", mode);
    await message("Remind me in 30 minutes to print tickets.");
    const r = await message(plants);
    expect(r.text).not.toContain("?.");
    expect(timers()[1]).toMatchObject({
      text: "water my plants",
      due: clock + 120000,
    });
    vi.setSystemTime(clock + 14000);
    const id = randomUUID();
    const parent = mode === "1" ? r.providerId : undefined;
    const reply = await message(
      "Actually, cancel it nvm",
      parent,
      Date.now(),
      id,
    );
    expect(reply.text).toMatch(/cancel.*water your plants/i);
    await message("Actually, cancel it nvm", parent, Date.now(), id);
    const list = await message("Hey Florence, what’s my list of reminders?");
    expect(list.text).toContain("print tickets");
    expect(list.text).not.toContain("plants");
    expect(timers().map((r) => r.status)).toEqual(["scheduled", "canceled"]);
    expect(await dispatchDueReminders(vi.fn(), clock + 600000)).toBe(0);
  },
);

it("can finish an earlier cancellation question by naming the activity", async () => {
  const receipt = await message(plants);
  vi.setSystemTime(clock + 14000);
  // Restore the prior version's unresolved interaction, without executing
  // the cancellation against the new code in this fixture.
  await message("What reminders do I have?");
  update((db) => {
    db.messages.at(-2)!.text = "Actually, cancel it nvm";
    db.messages.at(-1)!.text =
      "I haven’t changed your list. Which task or reminder did you mean?";
  });
  vi.setSystemTime(clock + 39000);
  const result = await message("The watering plants one");
  expect(receipt.providerId).toBeTruthy();
  expect(result.text).toMatch(/cancel.*water your plants/i);
  expect(timers()[0].status).toBe("canceled");
  expect(await dispatchDueReminders(vi.fn(), clock + 120000)).toBe(0);
});

it.each([
  "Read my tasks",
  "Can you list my tasks please?",
  "What’s on my to-do list?",
  "Hey Florence, show me what tasks I have",
])("a list request doesn't become a reminder title: %s", async (command) => {
  await message("Add task return library books");
  await message("Remind me in 15 minutes");
  const result = await message(command);
  expect(result.text).toContain("return library books");
  expect(timers()).toHaveLength(0);
});

it.each([0, 18 * 60_000])("leaves a greeting alone after an old generic reminder question (delay %s)", async (delay) => {
  await message("Could you remind me to stretch every minute?");
  update(db => {
    db.messages.at(-1)!.text = "I haven’t changed your list. Which task or reminder did you mean?";
  });
  vi.setSystemTime(clock + delay);
  const greeting = await message("Hello!");
  expect(greeting.text).not.toMatch(/remind|changed|cancel|match that reply/i);
  expect(timers()[0].status).toBe("scheduled");
});

it("checks the actual list before asking which reminders to stop", async () => {
  expect((await message("Can you cancel the reminders?")).text).toMatch(/no pending reminders/i);
  expect((await message("What reminders do I have?")).text).toMatch(/no pending reminders/i);
  expect(timers()).toEqual([]);
  await message("Remind me in 15 minutes to stretch");
  expect((await message("Could you cancel my reminders?")).text).toMatch(/canceled.*stretch/);
  expect(timers()[0].status).toBe("canceled");
});

it("asks which when several reminders match, and never treats a topic change as a selection", async () => {
  await message("Remind me in 15 minutes to stretch");
  await message("Remind me in 20 minutes to print the ticket");
  const choice = await message("Can you cancel the reminders?");
  expect(choice.text).toMatch(/Which reminder[\s\S]*stretch[\s\S]*print the ticket/);
  const greeting = await message("Hi!");
  expect(greeting.text).not.toMatch(/remind|changed|cancel|match that reply/i);
  expect(timers().map(t => t.status)).toEqual(["scheduled","scheduled"]);
});

it("follows a new request after a social acknowledgment, without activating old instructions", async () => {
  await message("What reminders do I have?");
  const result = await message("Great, can you set a reminder for me to water plants every 2 minutes");
  expect(result.text).toMatch(/I’ll remind you to water plants every 2 minutes/);
  expect(timers()).toMatchObject([{text: "water plants", status: "scheduled", due: clock + 120_000}]);
  expect((await message("Cool, what's on my reminder list?")).text).toContain("water plants");
  expect((await message("Thanks, could you cancel the reminders?")).text).toContain("I canceled");
  expect(timers().map(t => t.status)).toEqual(["canceled"]);
});

it("explains previous items after a list without turning a record number into a count", async () => {
  await message("Remind me in 1 minute to stretch");
  vi.setSystemTime(clock + 61_000);
  await dispatchDueReminders(async () => true);
  for (let n = 0; n < 2; n++) {
    await message("Remind me every 2 minutes to water my plants");
    await message("Cancel the reminder");
  }
  await message("Remind me every 2 minutes to water my plants");
  const list = await message("What reminders do I have?");
  expect(list.text).toContain("You have one reminder.");
  expect(list.text).not.toContain("4.");
  const before = timers();
  const earlier = await message("What were the other three?");
  expect(earlier.text).toContain("Sent · stretch");
  expect(earlier.text.match(/Canceled · water my plants/g)).toHaveLength(2);
  expect((await message("What were the other items on my list?")).text).toBe(earlier.text);
  expect(timers()).toEqual(before);
  expect(timers().map(r => r.status)).toEqual(["accepted","canceled","canceled","scheduled"]);
});

it("keeps an unrelated reply from opening reminder history", async () => {
  await message("Remind me in 1 minute to check the mailbox");
  await message("Cancel the reminder");
  await message("What reminders do I have?");
  const answer = await message("What were the others?", randomUUID());
  expect(answer.text).not.toContain("check the mailbox");
});

it("handles a change of mind after the first alert without a planning call", async () => {
  const created = await message("Can you set up a reminder to water my plants every 2 minutes?");
  expect(created.text).toMatch(/water your plants every 2 minutes/);
  const notify = vi.fn(async () => true);
  vi.setSystemTime(clock + 127_000);
  expect(await dispatchDueReminders(notify)).toBe(1);
  vi.setSystemTime(clock + 145_000);
  const stopped = await message("Actually, nevermind, can you cancel the reminder?");
  expect(stopped.text).toMatch(/canceled.*water your plants/i);
  expect(timers().map(r => r.status)).toEqual(["canceled"]);
  expect(await dispatchDueReminders(notify, clock + 240_000)).toBe(0);
  expect(notify).toHaveBeenCalledOnce();
});

it.each([
  ["Remind me to check on the laundry tomorrow morning", "9 am", "check on the laundry", "2026-12-14T09:00:00-08:00"],
  ["Remind me to check in with Sam next Tuesday at 8", "PM", "check in with Sam", "2026-12-15T20:00:00-08:00"],
] as const)("keeps the complete activity through a short answer to %s", async (text, answer, title, when) => {
  const question = await message(text);
  expect(question.text).toContain("?");
  expect(timers()).toHaveLength(0);
  await message(answer, question.providerId);
  expect(timers()).toMatchObject([{text: title, due: Date.parse(when)}]);
});

it.each([
  ["Remind me to call Mom Friday at 5 pm", "call Mom"],
  ["Remind me to call Mom Friday 5 pm", "call Mom"],
  ["Remind me Friday at 5 pm to call Mom", "call Mom"],
  ["Remind me to call Mom at 5 pm Friday", "call Mom"],
  ["Remind me to call Mom at 5pm on Friday", "call Mom"],
  ["Remind me at 5 pm on Friday to call Mom", "call Mom"],
  ["Remind me to check in with Sam next Friday at 5pm", "check in with Sam"],
  ["Remind me to check on the laundry Fri at 5 PM", "check on the laundry"],
  ["Remind me to call Mom December 18 at 5 pm", "call Mom"],
])("shows and saves the actual date for %s", async (text, title) => {
  const receipt = await message(text);
  expect(receipt.text).toContain("on Fri, Dec 18 at 5:00 PM PST");
  expect(timers()).toMatchObject([{
    text: title, due: Date.parse("2026-12-18T17:00:00-08:00"),
  }]);
});

it.each([
  "Remind me in 10 minutes to check the laundry and in 20 minutes to take it out",
  "Remind me in 10 minutes to check the laundry, then remind me in 20 minutes to take it out.",
  "Remind me in 10 minutes to stretch, and again in 20 minutes",
  "Remind me at 8 pm to feed the dog and at 9 pm to close the gate",
  "Remind me to call Mom 5 days from now at 4 pm",
])("keeps an extra time out of the title in %s", async (text) => {
  const receipt = await message(text);
  expect(receipt.text).toContain("separately");
  expect(timers()).toEqual([]);
});

async function sendAlert(text: string, id: string) {
  await sendPhoton(text, id);
  return !!read().messages.find(m => m.id === id)?.providerId;
}

async function firstRepeat() {
  await message("Remind me to stretch every 10 minutes");
  await message("Remind me to water plants every 2 minutes");
  vi.setSystemTime(clock + 127_000);
  expect(await dispatchDueReminders(sendAlert)).toBe(1);
  const alert = read().messages.at(-1)!;
  vi.setSystemTime(clock + 130_000);
  return alert;
}

it.each([
  ["Stop", true],
  ["Cancel it", true],
  ["Cancel the reminder", true],
  ["Stop reminding me to water plants", true],
  ["Stop", false],
  ["Cancel it", false],
] as const)("cancels the matching alert with %s, inline %s", async (text, inline) => {
  const alert = await firstRepeat();
  const answer = await message(text, inline ? alert.providerId : undefined);
  expect(answer.text).toMatch(/canceled.*water plants/i);
  expect(timers().map(r => r.status)).toEqual(["scheduled", "canceled"]);
  expect(await dispatchDueReminders(sendAlert, clock + 240_000)).toBe(0);
});

it.each(["stale", "duplicate", "failed", "changed", "wrong parent", "wrong number", "approval", "second alert"])(
  "does not retarget or cancel on a %s reply", async (kind) => {
    const alert = await firstRepeat();
    update(db => {
      const original = db.messages.at(-1)!;
      if (kind === "duplicate") db.messages.unshift({ ...original });
      if (kind === "changed") original.text = "Time to stretch.";
      if (kind === "failed") original.failed = true;
      if (kind === "approval") db.approvals.push({ status: "pending" } as DB["approvals"][number]);
    });
    if (kind === "stale") vi.setSystemTime(clock + 430_000);
    if (kind === "second alert") {
      vi.setSystemTime(clock + 241_000);
      expect(await dispatchDueReminders(sendAlert)).toBe(1);
    }
    await message(kind === "wrong number" ? "Cancel reminder 1" : "Stop",
      kind === "wrong parent" ? randomUUID() : alert.providerId);
    expect(timers().map(r => r.status)).toEqual(["scheduled", "scheduled"]);
    if (kind === "approval") expect(read().approvals[0].status).toBe("pending");
  },
);

it.each([1, 7_000, 10_001, 60_000])("applies bounded tolerance to a final poll delayed %d ms", async delay => {
  await message("Remind me to stretch every 20 minutes for an hour");
  for (let i = 1; i <= 3; i++) {
    vi.setSystemTime(clock + i * 1_200_000 + delay);
    expect(await dispatchDueReminders(sendAlert)).toBe(i === 3 && delay > 15_000 ? 0 : 1);
    expect(await dispatchDueReminders(sendAlert)).toBe(0);
  }
  expect(timers()[0].status).toBe(delay > 15_000 ? "expired" : "accepted");
});

async function webRequest(text: string, token: string) {
  const response = await consoleChat(new Request("http://localhost/api/chat", {
    method: "POST", headers: {
      "Content-Type": "application/json", cookie: "app_token=" + token,
    },
    body: JSON.stringify({ text, webReminderId: "web_000000000000" }),
  }));
  return (await response.json()).reply as string;
}

it.each(["valid", "no cookie", "wrong cookie", "no app token", "disabled", "timer off", "unpaired", "mock"])(
  "schedules from an opted-in authenticated console only (%s)", async mode => {
    vi.stubEnv("APP_TOKEN", mode === "no app token" ? "" : "fixture");
    vi.stubEnv("KUEBIKO_WEB_REMINDERS", mode === "disabled" ? "0" : "1");
    vi.stubEnv("KUEBIKO_REMINDERS", mode === "timer off" ? "0" : "1");
    if (mode === "unpaired") update(db => { delete db.photonSpace; });
    if (mode === "mock") config.photon.mock = true;
    const reply = await webRequest("Remind me to call Mom Friday at 5 pm",
      mode === "no cookie" ? "" : mode === "wrong cookie" ? "other" : "fixture");
    if (mode !== "valid") {
      expect(reply).toContain("paired phone");
      expect(timers()).toEqual([]);
      return;
    }
    expect(reply).toContain("by iMessage");
    expect(reply).toContain("Fri, Dec 18 at 5:00 PM PST");
    expect((await message("My reminders")).text).toContain("call Mom");
    vi.setSystemTime(Date.parse("2026-12-18T17:00:01-08:00"));
    expect(await dispatchDueReminders(sendAlert)).toBe(1);
    expect(read().messages.at(-1)?.text).toBe("Time to call Mom.");
    expect(await dispatchDueReminders(sendAlert)).toBe(0);
  },
);

it("preserves weekdays and the count across a clock edit and a single skip", async () => {
  const receipt = await message("Remind me to stretch every weekday at 9 am for 3 times");
  const moved = await message("Actually, 10 am instead.", receipt.providerId);
  expect(moved.text).toContain("every weekday at 10:00 AM Pacific");
  const skipped = await message("Cancel just tomorrow’s reminder", moved.providerId);
  expect(skipped.text).toContain("skipped");
  expect(skipped.text).toContain("Tue, Dec 15 at 10:00 AM PST");
  const send = vi.fn().mockResolvedValue(true);
  const monday = Date.parse("2026-12-14T10:00:00-08:00");
  expect(await dispatchDueReminders(send, monday)).toBe(0);
  for (let day = 1; day <= 3; day++)
    expect(await dispatchDueReminders(send, monday + day * 86_400_000)).toBe(day <= 2 ? 1 : 0);
});

it("preserves a series deadline and supports a retraction after a skip", async () => {
  await message("Remind me to stretch every 10 minutes for an hour");
  const moved = await message("Actually, every 15 minutes instead.");
  expect(moved.text).toContain("every 15 minutes until 2:00 PM PST");
  const skipped = await message("Skip the next one.");
  expect(skipped.text).toContain("at 1:30 PM PST");
  expect((await message("Cancel it", skipped.providerId)).text).toMatch(/canceled.*stretch/);
  expect(timers()[0].status).toBe("canceled");
});

it.each([
  "Actually, every 2 hours instead.",
  "Skip tomorrow’s reminder.",
  "Skip the next one if it rains.",
])("does not extend the schedule or guess which event to skip for %s", async text => {
  await message("Remind me to stretch every 10 minutes for an hour");
  const before = timers();
  await message(text);
  expect(timers()).toEqual(before);
});

it("permits a skip after the right alert, then continues at the original cadence", async () => {
  const alert = await firstRepeat();
  expect((await message("Skip the next one", alert.providerId)).text).toContain("skipped");
  expect(await dispatchDueReminders(sendAlert, clock + 240_000)).toBe(0);
  vi.setSystemTime(clock + 360_000);
  expect(await dispatchDueReminders(sendAlert)).toBe(1);
  expect(read().messages.at(-1)?.text).toBe("Time to water plants.");
});

it("does not treat a pasted quote or a prior web request as a new schedule", async () => {
  vi.stubEnv("APP_TOKEN", "fixture");
  vi.stubEnv("KUEBIKO_REMINDERS", "1");
  vi.stubEnv("KUEBIKO_WEB_REMINDERS", "1");
  const text = "Remind me in 10 minutes to pick up the mail";
  for (const phrase of ["The email says “" + text + "”", "Don’t remind me in 10 minutes to read"])
    await webRequest(phrase, "fixture");
  expect(timers()).toEqual([]);
  const webReminderId = read().messages.findLast(m => m.direction === "in")!.id;
  await handleTaskText(text, { by: "web", webReminderId });
  expect(timers()).toEqual([]);
  await webRequest(text, "fixture");
  const request = read().messages.findLast(m => m.direction === "in")!;
  await handleTaskText(text, { by: "web", webReminderId: request.id });
  expect(timers()).toHaveLength(1);
});
