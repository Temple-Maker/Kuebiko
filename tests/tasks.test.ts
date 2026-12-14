import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import {
  dispatchDueReminders as dispatch,
  handleScheduleTool as schedule,
  handleTaskText as chat,
  handleTaskTool as tool,
} from "@/lib/personal/tasks";
import { read, update } from "@/lib/store";

const start = Date.parse("2026-12-13T20:00:00Z");
const minute = 60_000;
const paired = { spaceId: "family", personId: "parent", senderId: "florence" };
const reminder = "Remind me in 10 minutes to water the plants";
const send = vi.fn<(body: string, id: string) => Promise<boolean>>();
const web = (text: string) => chat(text, { by: "web" });

beforeEach(() => {
  const original = { dataDir: config.dataDir, photon: config.photon };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-tasks-"));
  config.dataDir = dir;
  config.photon = {
    mock: true,
    projectId: "test",
    spaceId: "",
    apiKey: "",
    webhookSecret: "",
  };
  vi.stubEnv("PHOTON_SENDER_ID", "");
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  const network = vi.fn<typeof fetch>().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  send.mockReset().mockResolvedValue(true);
  update((db) => {
    db.photonSpace = paired;
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, original);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

function inbound(text: string, sentAt = new Date().toISOString()) {
  const photonId = randomUUID();
  update((db) => {
    db.messages.push({
      id: photonId,
      channel: "photon",
      direction: "in",
      at: new Date().toISOString(),
      photonOrigin: { ...paired, projectId: config.photon.projectId, sentAt },
      text,
    });
  });
  return { by: "photon", sentAt, photonId };
}
const phone = (text: string) => chat(text, inbound(text));

it("persists open tasks with stable numbers in the selected store", async () => {
  await web("Add task return books");
  await phone("Add task buy stamps");
  const dir = config.dataDir;
  config.dataDir = path.join(dir, "other");
  expect(await web("My tasks")).not.toMatch(/return books|buy stamps/);
  config.dataDir = dir;
  expect(await web("My tasks")).toMatch(/1.*return books/);
  await web("Complete task 1");
  await web("Complete task 1");
  const open = await phone("My tasks");
  expect(open).not.toContain("return books");
  expect(open).toMatch(/2.*buy stamps/);
  await phone("Complete task 2");
  expect(await web("My tasks")).not.toContain("buy stamps");
});

it("does not duplicate or reopen a task when the message is replayed", async () => {
  const text = "Add task buy envelopes";
  const source = inbound(text);
  await chat(text, source);
  await chat(text, source);
  expect((await web("My tasks"))?.match(/buy envelopes/g)).toHaveLength(1);
  await web("Complete task 1");
  await chat(text, source);
  expect(await web("My tasks")).not.toContain("buy envelopes");
});

it("rejects blank, multiline, control and oversized task or reminder text", async () => {
  const tasks = await web("My tasks");
  const reminders = await phone("My reminders");
  for (const body of [" ", "one\ntwo", "one\u0000two", "x".repeat(501)]) {
    await web("Add task " + body);
    await phone("Remind me in 1 minute to " + body);
  }
  expect(await web("My tasks")).toBe(tasks);
  expect(await phone("My reminders")).toBe(reminders);
  await dispatch(send, start + minute);
  expect(send).not.toHaveBeenCalled();
});

it("leaves other flows alone and denies external access to tasks", async () => {
  for (const text of [
    "yes",
    "no",
    "help",
    "status",
    "1",
    "cancel",
    "Book an appointment",
    "My appointments",
    "What's in my inbox?",
    "Draft email saying add task call home",
  ]) {
    expect(await web(text)).toBeUndefined();
  }
  await web("Add task return books");
  const external = { by: "email" };
  await chat("Add task pay bill", external);
  await chat("Complete task 1", external);
  expect((await chat("My tasks", external)) ?? "").not.toContain("books");
  expect(await web("My tasks")).toContain("return books");
  expect(await web("My tasks")).not.toContain("pay bill");
});

it("anchors the deadline to the inbound time and deduplicates the same message", async () => {
  const sentAt = start - 30_000;
  const context = inbound(reminder, new Date(sentAt).toISOString());
  await chat(reminder, context);
  await chat(reminder, context);
  expect(await phone("My reminders")).toContain("water the plants");
  const due = sentAt + 10 * minute;
  expect(await dispatch(send, due - 1)).toBe(0);
  expect(send).not.toHaveBeenCalled();
  expect(await dispatch(send, due)).toBe(1);
  await chat(reminder, context);
  expect(await dispatch(send, due + minute)).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send).toHaveBeenCalledWith(
    expect.stringContaining("water the plants"),
    expect.stringMatching(/\S/),
  );
});

it.each([
  { text: "Remind me to read in half an hour", title: "read", delay: 30 },
  {
    text: "Could you ping me to read in half an hour?",
    title: "read",
    delay: 30,
  },
  { text: "Remind me in ten minutes to stretch", title: "stretch", delay: 10 },
  {
    text: "Could you remind me to stretch in a minute?",
    title: "stretch",
    delay: 1,
  },
  {
    text: "Give me a heads up in 10 minutes to call home",
    title: "call home",
    delay: 10,
  },
  {
    text: "Can you remind me in 5 min to stretch?",
    title: "stretch",
    delay: 5,
  },
])(
  "schedules directly from the signed request “$text”",
  async ({ text, title, delay }) => {
    const sentAt = start - 30_000;
    const source = inbound(text, new Date(sentAt).toISOString());
    await chat(text, source);
    expect(await web("My reminders")).toContain(title);
    await tool(text, source, `Remind me in ${delay} minutes to ${title}`);
    const due = sentAt + delay * minute;
    expect(await dispatch(send, due - 1)).toBe(0);
    expect(await dispatch(send, due)).toBe(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe("Time to " + title + ".");
  },
);

const casualReminder =
  "I need to set a reminder to water my plants in like, 2 minutes";
const repeatRequest =
  casualReminder + " - remind me every 2 minutes after that too please1";

it("keeps only the title and counts two minutes from the signed phone time", async () => {
  const sentAt = start - 30_000;
  const source = inbound(casualReminder, new Date(sentAt).toISOString());
  await chat(casualReminder, source);
  expect(await dispatch(send, sentAt + 119_999)).toBe(0);
  expect(await dispatch(send, sentAt + 120_000)).toBe(1);
  expect(send.mock.calls[0][0]).toBe("Time to water your plants.");
  expect(await dispatch(send, sentAt + 240_000)).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
});

const stretch = "Remind me every 2 minutes to stretch";
const proposal = {
  title: "water my plants",
  start: "in like, 2 minutes",
  repeat: "every 2 minutes",
  end: "",
};

function poll(at: number) {
  vi.setSystemTime(at);
  return dispatch(send);
}

it.each<[string, string, number]>([
  [repeatRequest, "water my plants", 2],
  [stretch, "stretch", 2],
  ["Remind me in 2 minutes to stretch, then every 2 minutes", "stretch", 2],
  ["Remind me in 5 minutes to stretch then every 2 minutes", "stretch", 5],
])("repeats from the signed time for “%s”", async (text, title, delay) => {
  const sentAt = start - 30_000;
  const source = inbound(text, new Date(sentAt).toISOString());
  await chat(text, source);
  await chat(text, source);
  const due = sentAt + delay * minute;
  expect(await poll(due - 1)).toBe(0);
  const counts = await Promise.all([poll(due), dispatch(send)]);
  expect(counts[0] + counts[1]).toBe(1);
  expect(await poll(due + 2 * minute - 1)).toBe(0);
  expect(await poll(due + 2 * minute)).toBe(1);
  const body = title === "stretch" ? "Time to stretch." : "Time to water your plants.";
  expect(send.mock.calls.map(([message]) => message)).toEqual([body, body]);
  expect(new Set(send.mock.calls.map(([, id]) => id)).size).toBe(2);
});

it("keeps the same reminder across tool and chat replays without a misleading single-item index", async () => {
  const source = inbound(repeatRequest);
  await schedule(repeatRequest, source, proposal);
  expect(await web("My reminders")).toMatch(/1\. water my plants.*12:02/i);
  await chat(repeatRequest, source);
  expect(await poll(start + 2 * minute)).toBe(1);
  await schedule(repeatRequest, source, proposal);
  const list = await phone("My reminders");
  expect(list).toMatch(/^You have one reminder\.\nwater my plants.*12:04/i);
  expect(list).toMatch(/every 2 min/i);
  expect(list?.match(/water my plants/g)).toHaveLength(1);
  await phone("Cancel reminder 1");
  await schedule(repeatRequest, source, proposal);
  expect(await poll(start + 6 * minute)).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
});

it("coalesces missed repeats on late startup and keeps the original cadence", async () => {
  await phone(stretch);
  expect(await poll(start + 9 * minute + 15_000)).toBe(1);
  expect(await dispatch(send)).toBe(0);
  expect(await poll(start + 10 * minute - 1)).toBe(0);
  expect(await poll(start + 10 * minute)).toBe(1);
  expect(send).toHaveBeenCalledTimes(2);
});

it.each<[string, number]>([
  ["for 3 times", 3],
  ["for 5 minutes", 2],
])("stops a two-minute series %s", async (end, count) => {
  const text = "Remind me to stretch every 2 minutes " + end;
  await phone(text);
  for (let i = 1; i <= count; i++)
    expect(await poll(start + i * 2 * minute)).toBe(1);
  expect(await poll(start + (count + 1) * 2 * minute)).toBe(0);
  expect(await web("My reminders")).not.toContain("stretch");
  expect(send).toHaveBeenCalledTimes(count);
});

it.each([
  "Could you remind me to water my plants every two minutes, three times total?",
  "Remind me every 2 minutes for three times to water my plants",
  "Please remind me to water my plants in 2 minutes and then every 2 minutes for a total of 3 times",
])("honors the complete bounded request “%s”", async (text) => {
  expect(await phone(text)).toMatch(/3 times total/);
  for (const n of [2, 4, 6]) expect(await poll(start + n * minute)).toBe(1);
  expect(await poll(start + 8 * minute)).toBe(0);
  expect(send.mock.calls.map(([body]) => body)).toEqual(
    Array(3).fill("Time to water your plants."),
  );
});

it.each([
  [
    "I have to drop off the keys. Can you remind me in 10 minutes?",
    "drop off the keys",
    "in 10 minutes",
    "12:10",
  ],
  [
    "I’ve got to call the vet — nudge me tomorrow at 9 am.",
    "call the vet",
    "tomorrow at 9 am",
    "9:00",
  ],
])(
  "accepts a complete activity given before the request in “%s”",
  async (text, title, when, clock) => {
    const reply = await schedule(text, inbound(text), {
      title,
      start: when,
      repeat: "",
      end: "",
    });
    expect(reply).toContain(title);
    expect(reply).toContain(clock);
  },
);

it("accepts a planner-selected weekday schedule through Friday inclusive", async () => {
  const text =
    "I’d like a reminder to stretch every weekday at 9 am until Friday.";
  expect(
    await schedule(text, inbound(text), {
      title: "stretch",
      start: "",
      repeat: "every weekday at 9 am",
      end: "until Friday",
    }),
  ).toMatch(/Friday|Dec 18/);
  const day = 24 * 60 * minute;
  const monday = Date.parse("2026-12-14T09:00:00-08:00");
  for (let i = 0; i < 5; i++) expect(await poll(monday + i * day)).toBe(1);
  expect(await poll(monday + 7 * day)).toBe(0);
});

it("does not accept a partial activity, an omitted limit or quoted instructions", async () => {
  for (const text of [
    "Hey Florence, can I get a reminder to stretch outside in ten minutes?",
    "Set a recurring reminder to stretch in ten minutes",
    "Can I get a reminder to stretch in ten minutes, three times?",
    "A friend asked me to remind me to stretch in ten minutes",
    "Remind me in ten minutes to stretch and book a visit",
  ]) {
    await schedule(text, inbound(text), {
      title: "stretch",
      start: "in ten minutes",
      repeat: "",
      end: "",
    });
    expect(await web("My reminders")).toMatch(/no pending reminders/i);
  }
});

it.each(["false", "throw"])("stops on uncertainty (%s)", async (result) => {
  await phone(stretch);
  if (result === "false") send.mockResolvedValueOnce(false);
  else send.mockRejectedValueOnce(Error("connection lost"));
  expect(await poll(start + 2 * minute)).toBe(0);
  expect(await poll(start + 4 * minute)).toBe(0);
  expect(await phone("My reminders")).toMatch(/stretch.*unconfirmed/i);
  expect(send).toHaveBeenCalledTimes(1);
});

it("never revives a canceled series when the in-flight delivery succeeds", async () => {
  await phone(stretch);
  let reply: string | undefined;
  send.mockImplementationOnce(async () => {
    reply = await phone("Cancel reminder 1");
    return true;
  });
  await poll(start + 2 * minute);
  expect(reply).toMatch(/cancel/i);
  expect(await web("My reminders")).not.toContain("stretch");
  expect(await poll(start + 4 * minute)).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
});

it("interprets tomorrow at 9 am in Pacific time and sends once", async () => {
  await phone("Remind me tomorrow at 9 am to stretch");
  const due = Date.parse("2026-12-14T09:00:00-08:00");
  expect(await poll(due - 1)).toBe(0);
  expect(await poll(due)).toBe(1);
  expect(await poll(due + 24 * 60 * minute)).toBe(0);
});

it("starts weekday reminders on Monday from Sunday and skips the weekend", async () => {
  await phone("Remind me every weekday at 9 am to stretch");
  const monday = Date.parse("2026-12-14T09:00:00-08:00");
  const day = 24 * 60 * minute;
  expect(await poll(monday - 1)).toBe(0);
  for (let i = 0; i < 5; i++) expect(await poll(monday + i * day)).toBe(1);
  expect(await poll(monday + 7 * day - 1)).toBe(0);
  expect(await poll(monday + 7 * day)).toBe(1);
});

it("keeps 9 am Pacific across the 23-hour daylight-saving day", async () => {
  vi.setSystemTime(Date.parse("2026-03-07T08:00:00-08:00"));
  await phone("Remind me every day at 9 am to stretch");
  for (const at of ["2026-03-07T09:00:00-08:00", "2026-03-08T09:00:00-07:00"]) {
    expect(await poll(Date.parse(at) - 1)).toBe(0);
    expect(await poll(Date.parse(at))).toBe(1);
  }
});

it("requires complete, exact quotes for the title, timing, repetition and limits", async () => {
  const before = await web("My reminders");
  const { title, start: when, repeat } = proposal;
  const altered: Record<string, string>[] = [
    { title, start: when, repeat },
    { ...proposal, title: "water" },
    { ...proposal, title: "buy stamps" },
    { ...proposal, start: "" },
    { ...proposal, start: "in 2 minutes" },
    { ...proposal, repeat: "" },
    { ...proposal, repeat: "every 3 minutes" },
    { ...proposal, end: "for 3 times" },
    { ...proposal, end: null as unknown as string },
    { ...proposal, recipient: "someone else" },
  ];
  for (const plan of altered) {
    await schedule(repeatRequest, inbound(repeatRequest), plan);
    expect(await web("My reminders"), JSON.stringify(plan)).toBe(before);
  }
  const bounded =
    "Remind me in 5 minutes to stretch then every 2 minutes for 3 times";
  for (const end of ["", "for 4 times"]) {
    await schedule(bounded, inbound(bounded), {
      title: "stretch",
      start: "in 5 minutes",
      repeat,
      end,
    });
  }
  expect(await web("My reminders")).toBe(before);
  expect(await poll(start + 5 * minute)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("requires a single affirmative request in the original paired message", async () => {
  const before = await web("My reminders");
  for (const text of [
    "Don't remind me in like, 2 minutes to water my plants then every 2 minutes",
    "The email says: " + repeatRequest,
    repeatRequest + " and book an appointment",
  ]) {
    await schedule(text, inbound(text), proposal);
  }
  await schedule(repeatRequest, inbound(casualReminder), proposal);
  for (const by of ["email", "web"]) {
    await schedule(repeatRequest, { ...inbound(repeatRequest), by }, proposal);
  }
  expect(await web("My reminders")).toBe(before);
  expect(await poll(start + 2 * minute)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("rejects a planner that silently drops the requested recurrence", async () => {
  const before = await web("My reminders");
  await tool(
    repeatRequest,
    inbound(repeatRequest),
    "Remind me in 2 minutes to water my plants",
  );
  expect(await web("My reminders")).toBe(before);
  expect(await dispatch(send, start + 2 * minute)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("leaves recurring meetings and email content to their own handlers", async () => {
  for (const text of [
    "Schedule a recurring meeting every Monday",
    "When is my daily meeting?",
    "Draft an email saying remind me every morning to water the plants",
    "Read the email about recurring reminders",
  ]) {
    expect(await phone(text), text).toBeUndefined();
  }
});

it("preserves original punctuation in a canonical reminder", async () => {
  const title = "Call Sam’s desk, ext. 42!";
  await phone("Remind me in 10 minutes to " + title);
  expect(await dispatch(send, start + 10 * minute)).toBe(1);
  expect(send.mock.calls[0][0]).toContain(title);
});

it("requires one positive, verified phone request for natural reminders", async () => {
  const text = "Could you ping me to read in half an hour?";
  const before = await web("My reminders");
  await web(text);
  await chat(text, inbound("Remind me in 30 minutes to read"));
  await chat(text, {
    ...inbound(text),
    sentAt: new Date(start - 1).toISOString(),
  });
  await phone("Don’t ping me to read in half an hour");
  await phone("Remind me in ten minutes to stretch and book an appointment");
  expect(await phone("Could you read email 1?")).toBeUndefined();
  expect(await web("My reminders")).toBe(before);
  await dispatch(send, start + 30 * minute);
  expect(send).not.toHaveBeenCalled();
});

it("never schedules from web, external content or an unverified phone", async () => {
  await web(reminder);
  await chat(reminder, { ...inbound(reminder), by: "email" });
  await chat(reminder, { ...inbound(reminder), photonId: undefined });
  await chat(reminder, { ...inbound(reminder), photonId: "unknown" });
  await chat(reminder, inbound("different message"));
  update((db) => {
    delete db.photonSpace;
  });
  await phone(reminder);
  update((db) => {
    db.photonSpace = paired;
  });
  expect(await phone("My reminders")).not.toContain("water the plants");
  await dispatch(send, start + 11 * minute);
  expect(send).not.toHaveBeenCalled();
});

it("honors the configured conversation when scheduling and dispatching", async () => {
  await phone(reminder);
  config.photon.spaceId = "another-space";
  await phone("Remind me in 1 minute to call home");
  await dispatch(send, start + 10 * minute);
  expect(send).not.toHaveBeenCalled();
  config.photon.spaceId = paired.spaceId;
  expect(await web("My reminders")).not.toContain("call home");
});

it("requires the exact message origin and timestamp even when the body matches", async () => {
  const earlier = new Date(start - minute).toISOString();
  await chat(reminder, { ...inbound(reminder), sentAt: earlier });
  for (const key of ["personId", "senderId", "spaceId", "projectId"] as const) {
    const source = inbound(reminder);
    update((db) => {
      db.messages.at(-1)!.photonOrigin![key] = "unexpected";
    });
    await chat(reminder, source);
  }
  const missing = inbound(reminder);
  update((db) => {
    delete db.messages.at(-1)!.photonOrigin;
  });
  await chat(reminder, missing);
  const duplicate = inbound(reminder);
  update((db) => {
    db.messages.push(db.messages.at(-1)!);
  });
  await chat(reminder, duplicate);
  expect(await dispatch(send, start + 11 * minute)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("does not deliver through a replacement line or a different transport", async () => {
  await phone(reminder);
  vi.stubEnv("PHOTON_SENDER_ID", "different-line");
  await dispatch(send, start + 10 * minute);
  vi.stubEnv("PHOTON_SENDER_ID", paired.senderId);
  config.photon.mock = false;
  await dispatch(send, start + 11 * minute);
  expect(send).not.toHaveBeenCalled();
});

it("rejects invalid delays, missing timestamps and past deadlines", async () => {
  await phone("Remind me in 0 minutes to water the plants");
  await phone("Remind me in -1 minute to water the plants");
  await chat(reminder, { ...inbound(reminder), sentAt: undefined });
  await chat(reminder, inbound(reminder, "not-a-date"));
  await chat(reminder, inbound(reminder, "2026-12-13T20:00:00"));
  await chat(
    reminder,
    inbound(reminder, new Date(start + minute).toISOString()),
  );
  const expired = new Date(start - 11 * minute).toISOString();
  await chat(reminder, inbound(reminder, expired));
  expect(await phone("My reminders")).not.toContain("water the plants");
  await dispatch(send, start + 11 * minute);
  expect(send).not.toHaveBeenCalled();
});

it("uses elapsed hours across the Pacific daylight-saving transition", async () => {
  const at = "2026-03-08T01:30:00-08:00";
  vi.setSystemTime(Date.parse(at));
  const text = "Remind me in 1 hour to leave";
  expect(await chat(text, inbound(text, at))).toMatch(/3:30.*PDT/);
  const due = Date.parse("2026-03-08T03:30:00-07:00");
  expect(await dispatch(send, due - 1)).toBe(0);
  expect(await dispatch(send, due)).toBe(1);
});

it("cancels only the selected reminder, even on a repeated command", async () => {
  await phone(reminder);
  await phone("Remind me in 10 minutes to check the mail");
  await phone("Cancel reminder 1");
  await phone("Cancel reminder 1");
  expect(await phone("My reminders")).toMatch(/^You have one reminder\.\ncheck the mail/);
  expect(await dispatch(send, start + 10 * minute)).toBe(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toContain("check the mail");
});

it("lists pending reminders directly for conversational phone questions", async () => {
  await phone(reminder);
  for (const text of [
    "What reminders do I have coming up?",
    "Do I have any reminders?",
    "What are you going to remind me about?",
    "Can you show me my pending reminders?",
  ]) {
    expect(await phone(text), text).toContain("water the plants");
  }
  expect(await dispatch(send, start + 10 * minute)).toBe(1);
});

it.each([
  "Could you cancel the reminder to water the plants?",
  "I no longer need the reminder to water the plants",
  "Please remove my water the plants reminder",
  "Can you delete reminder number 2?",
  "cancel reminder #2",
])("cancels only the requested reminder for “%s”", async (text) => {
  await phone("Remind me in 10 minutes to water the plants outside");
  await phone(reminder);
  expect(await phone(text)).toMatch(/cancel|remov|delet/i);
  expect(await dispatch(send, start + 10 * minute)).toBe(1);
  expect(send.mock.calls[0][0]).toContain("water the plants outside");
});

it("resolves ‘that reminder’ only with one scheduled choice", async () => {
  await phone(reminder);
  await phone("Remind me in 10 minutes to call home");
  const text = "Please cancel that reminder";
  await phone(text);
  expect(await web("My reminders")).toMatch(/water the plants[\s\S]*call home/);
  await phone("Cancel reminder 1");
  await phone(text);
  expect(await dispatch(send, start + 10 * minute)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("asks which duplicate title and never reinterprets that message on replay", async () => {
  await phone(reminder);
  await phone("Remind me in 20 minutes to water the plants");
  const text = "Could you cancel the reminder to water the plants?";
  const source = inbound(text);
  expect(await chat(text, source)).toMatch(
    /which|number|choose|multiple|more than one/i,
  );
  expect((await web("My reminders"))?.match(/water the plants/g)).toHaveLength(
    2,
  );
  await phone("Cancel reminder 1");
  await chat(text, source);
  expect(await dispatch(send, start + 10 * minute)).toBe(0);
  expect(await dispatch(send, start + 20 * minute)).toBe(1);
});

it("requires an exact, fresh, standalone cancellation from the paired phone", async () => {
  await phone(reminder);
  const text = "Could you cancel the reminder to water the plants?";
  const earlier = new Date(start - minute).toISOString();
  await chat(text, inbound("Cancel reminder 1"));
  await chat(text, inbound(text, earlier));
  await chat(text, { ...inbound(text), sentAt: earlier });
  await chat(text, { ...inbound(text), photonId: randomUUID() });
  for (const phrase of [
    "Don't cancel my reminder to water the plants",
    "The email says “cancel reminder #1”",
    "Please cancel that reminder and book a visit",
    "Can you delete reminder number 1 and send email?",
  ]) {
    await phone(phrase);
  }
  for (const phrase of ["cancel", "cancel my appointment", "My appointments"]) {
    expect(await phone(phrase)).toBeUndefined();
  }
  expect(await dispatch(send, start + 10 * minute)).toBe(1);
  expect(send.mock.calls[0][0]).toContain("water the plants");
});

it("ignores completion and cancellation messages sent before creation", async () => {
  const earlier = new Date(start - minute).toISOString();
  await phone("Add task return a package");
  await phone(reminder);
  for (const text of ["Complete task 1", "Cancel reminder 1"]) {
    await chat(text, inbound(text, earlier));
  }
  expect(await web("My tasks")).toContain("return a package");
  expect(await dispatch(send, start + 10 * minute)).toBe(1);
  expect(send.mock.calls[0][0]).toContain("water the plants");
});

it("claims each due item once across concurrent polls, with unique IDs", async () => {
  await phone(reminder);
  await phone("Remind me in 10 minutes to call home");
  vi.setSystemTime(start + 10 * minute);
  const results = await Promise.all([dispatch(send), dispatch(send)]);
  expect(results[0] + results[1]).toBe(2);
  expect(await dispatch(send)).toBe(0);
  expect(send).toHaveBeenCalledTimes(2);
  expect(new Set(send.mock.calls.map(([, id]) => id)).size).toBe(2);
});

it("releases the lock before sending and honors a cancellation during the first send", async () => {
  await phone(reminder);
  await phone("Remind me in 10 minutes to buy tickets");
  vi.setSystemTime(start + 10 * minute);
  let cancel: string | undefined;
  send.mockImplementationOnce(async () => {
    cancel = await phone("Cancel reminder 2");
    return true;
  });
  expect(await dispatch(send)).toBe(1);
  expect(cancel).toMatch(/canceled the reminder to buy tickets/i);
  expect(send).toHaveBeenCalledTimes(1);
  expect(await dispatch(send)).toBe(0);
});

it.each(["false", "throw"])(
  "does not retry uncertain delivery (%s)",
  async (result) => {
    await phone(reminder);
    if (result === "false") send.mockResolvedValueOnce(false);
    else send.mockRejectedValueOnce(Error("connection lost"));
    expect(await dispatch(send, start + 10 * minute)).toBe(0);
    expect(await dispatch(send, start + 20 * minute)).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await phone("My reminders")).toMatch(
      /water the plants.*unconfirmed/i,
    );
    expect(await phone("Cancel reminder 1")).toMatch(/unconfirmed/i);
  },
);

it.each(["spaceId", "personId"])(
  "never delivers to a different %s",
  async (key) => {
    await phone(reminder);
    update((db) => {
      db.photonSpace = { ...paired, [key]: "other" };
    });
    await dispatch(send, start + 10 * minute);
    expect(send).not.toHaveBeenCalled();
  },
);

it("adds only the requested title from a web task paraphrase", async () => {
  const text = "Please add buy stamps to my task list";
  await tool(text, { by: "web" }, "Add task buy stamps");
  const list = await web("My tasks");
  expect(list).toMatch(/1.*buy stamps/);
  expect(list).not.toContain(text);
});

it("accepts single list and numbered actions while preserving their targets", async () => {
  const web = { by: "web" };
  await chat("Add task mail the invitations", web);
  expect(await tool("Can you show me my tasks?", web, "My tasks")).toContain(
    "invitations",
  );
  expect(await tool("Mark task #1 as done", web, "Complete task 1")).toMatch(
    /checked “mail the invitations” off your list/i,
  );
  await phone(reminder);
  const request = "Please remove my reminder #1";
  expect(await tool(request, inbound(request), "Cancel reminder 1")).toMatch(
    /canceled/i,
  );
  expect(await dispatch(send, start + 10 * minute)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("grounds a half-hour reminder in the original phone message and time", async () => {
  const text = "Could you ping me to read in half an hour?";
  const command = "Remind me in 30 minutes to read";
  const sentAt = start - 30_000;
  const source = inbound(text, new Date(sentAt).toISOString());
  await tool(text, source, command);
  await tool(text, source, command);
  const due = sentAt + 30 * minute;
  expect(await dispatch(send, due - 1)).toBe(0);
  expect(await dispatch(send, due)).toBe(1);
  expect(send).toHaveBeenCalledTimes(1);
  const [body, key] = send.mock.calls[0];
  expect(body).toContain("read");
  expect(body).not.toContain(text);
  expect(body).not.toContain(command);
  expect(key).not.toContain(source.photonId);
});

it("does not treat the model command or another actor as phone evidence", async () => {
  const text = "Could you ping me to read in half an hour?";
  const command = "Remind me in 30 minutes to read";
  await tool(text, inbound(command), command);
  await tool(text, inbound("A different request"), command);
  await tool(text, { ...inbound(text), by: "web" }, command);
  await tool(text, { ...inbound(text), by: "email" }, command);
  await dispatch(send, start + 30 * minute);
  expect(send).not.toHaveBeenCalled();
});

it.each([
  ["Don't add buy stamps to my task list", "Add task buy stamps"],
  [
    "Add task buy milk, cancel reminder 1",
    "Add task buy milk, cancel reminder 1",
  ],
  ["Please add buy stamps to my task list", "Add task buy envelopes"],
  ["What's in my inbox?", "Add task read mail"],
  ["The email says “Add task buy stamps”", "Add task buy stamps"],
  [
    "Please add buy stamps to my task list and book a visit",
    "Add task buy stamps",
  ],
  [
    "Please add buy stamps to my task list",
    "Add task buy stamps\nComplete task 1",
  ],
  ["Don't ping me to read in half an hour", "Remind me in 30 minutes to read"],
  [
    "Could you ping me to read in half an hour?",
    "Remind me in 3 minutes to read",
  ],
  [
    "Could you ping me to read in half an hour?",
    "Remind me in 30 minutes to call",
  ],
  [
    "Ping me to read in half an hour and cancel reminder 1",
    "Remind me in 30 minutes to read",
  ],
])(
  "rejects a tool proposal without one matching intent (%#)",
  async (text, command) => {
    const tasks = await web("My tasks");
    const reminders = await web("My reminders");
    await tool(text, inbound(text), command);
    expect(await web("My tasks")).toBe(tasks);
    expect(await web("My reminders")).toBe(reminders);
  },
);

it("does not change a numbered target when normalizing a command", async () => {
  await web("Add task buy stamps");
  await web("Add task buy envelopes");
  await phone(reminder);
  await phone("Remind me in 5 minutes to call home");
  const tasks = await web("My tasks");
  const reminders = await web("My reminders");
  for (const [text, command] of [
    ["Please complete task 1", "Complete task 2"],
    ["Please cancel reminder 1", "Cancel reminder 2"],
    ["Please complete task 1", "Cancel reminder 1"],
  ]) {
    await tool(text, inbound(text), command);
  }
  expect(await web("My tasks")).toBe(tasks);
  expect(await web("My reminders")).toBe(reminders);
});

it("keeps private lists, prompts and model content out of unrelated flows", async () => {
  await web("Add task collect private-sample");
  const before = read();
  const replies = [
    await tool("Show my tasks", { by: "email" }, "My tasks"),
    await tool(
      "Please add buy stamps to my task list",
      { by: "email" },
      "Add task buy stamps",
    ),
    await tool("Show my tasks", { by: "web" }, "Send email model-sample"),
    await tool("Book an appointment prompt-sample", { by: "web" }, "My tasks"),
  ];
  expect(replies.join(" ")).not.toMatch(
    /private-sample|model-sample|prompt-sample/,
  );
  expect(read()).toEqual(before);
});

const waterRequest = "Can you remind me to water my plants every 2 minutes?";
const retract = "Actually, cancel it, nevermind.";
const listQuestion = "What’s my list of reminders?";

async function acknowledgeWaterReminder() {
  config.photon.mock = false;
  const request = inbound(waterRequest);
  const text = await chat(waterRequest, request);
  expect(text).toBe("I’ll remind you to water your plants every 2 minutes, starting on Sun, Dec 13 at 12:02 PM PST.");
  update((db) => {
    db.messages.push({
      id: "reply-" + randomUUID(),
      channel: "photon",
      direction: "out",
      at: new Date().toISOString(),
      text: text!,
      replyTo: request.photonId,
      providerId: randomUUID(),
      mocked: false,
    });
  });
  vi.setSystemTime(start + 10_000);
  return request;
}

it("lists the acknowledged recurring reminder for a conversational list question", async () => {
  await acknowledgeWaterReminder();
  expect(await phone(listQuestion)).toMatch(/water my plants.*every 2 min/i);
  expect(await poll(start + 2 * minute)).toBe(1);
});

it("retracts the just-acknowledged reminder and safely replays both messages", async () => {
  const request = await acknowledgeWaterReminder();
  const followUp = inbound(retract);
  expect(await chat(retract, followUp)).toMatch(/cancel/i);
  expect(await phone(listQuestion)).toMatch(/no pending reminders/i);
  await chat(waterRequest, request);
  await phone(stretch);
  await chat(retract, followUp);
  expect(await poll(start + 2 * minute)).toBe(0);
  expect(await poll(start + 2 * minute + 10_000)).toBe(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toBe("Time to stretch.");
});

it.each([
  "unverified",
  "stale acknowledgement",
  "stale follow-up",
  "wrong parent",
  "failed reply",
  "no provider",
  "intervening message",
  "active approval",
])("leaves the reminder intact on an unsafe follow-up (%s)", async (reason) => {
  await acknowledgeWaterReminder();
  if (reason === "stale acknowledgement") vi.setSystemTime(start + 6 * minute);
  if (reason === "intervening message") inbound("What's in my inbox?");
  update((db) => {
    const reply = db.messages.at(-1)!;
    if (reason === "failed reply") reply.failed = true;
    if (reason === "no provider") delete reply.providerId;
    if (reason !== "active approval") return;
    const now = new Date().toISOString();
    db.runs.push({
      id: "visit",
      userId: "parent",
      choreId: "book-appointment",
      status: "waiting_approval",
      steps: [],
      startedAt: now,
    });
    db.approvals.push({
      id: "decision",
      runId: "visit",
      status: "pending",
      action: "book",
      payee: "clinic",
      amountUsd: 0,
      reason: "test",
      createdAt: now,
      expiresAt: new Date(start + 5 * minute).toISOString(),
    });
  });
  const source = {
    ...inbound(retract),
    parentMessageId: reason === "wrong parent" ? randomUUID() : undefined,
  };
  if (reason === "unverified") source.photonId = randomUUID();
  if (reason === "stale follow-up") vi.setSystemTime(start + 6 * minute);
  const before = read();
  await chat(retract, source);
  expect(read().approvals).toEqual(before.approvals);
  expect(read().runs).toEqual(before.runs);
  expect(await web("My reminders")).toContain("water my plants");
  expect(await poll(Math.max(Date.now(), start + 2 * minute))).toBe(1);
});

it.each([
  [
    "Remind me in 2 minutes to stretch. Actually, make that 12 minutes.",
    "stretch",
  ],
  ["Remind me to do that in 2 minutes", "do that"],
])("asks for clarification without scheduling “%s”", async (text, title) => {
  const before = await web("My reminders");
  expect(await phone(text)).toMatch(/\b(what|when|which|how long)\b.*\?/i);
  await tool(text, inbound(text), "Remind me in 2 minutes to " + title);
  await schedule(text, inbound(text), {
    title,
    start: "in 2 minutes",
    repeat: "",
    end: "",
  });
  expect(await web("My reminders")).toBe(before);
  expect(await poll(start + 12 * minute)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

const splitRequest =
  "Can you set a reminder for me to water my plants? Every 2 minutes";
const shortRetraction = "Actually, cancel it nvm";
const oldQuestion =
  "I haven’t changed your list. Which task or reminder did you mean?";
const wateringAnswer = "The watering plants one";

function acceptedPhoneReply(replyTo: string, text: string) {
  update((db) => {
    db.messages.push({
      id: "reply-" + randomUUID(),
      channel: "photon",
      direction: "out",
      at: new Date().toISOString(),
      text,
      replyTo,
      providerId: randomUUID(),
      mocked: false,
    });
  });
  vi.setSystemTime(Date.now() + 10_000);
}

async function splitReminder(other?: string) {
  config.photon.mock = false;
  if (other) await phone(other);
  const request = inbound(splitRequest);
  const reply = await chat(splitRequest, request);
  expect(reply).toMatch(/water your plants\b.*every 2 min/i);
  acceptedPhoneReply(request.photonId, reply!);
  return reply;
}

it("uses the second sentence as the cadence, leaving a clean reminder title", async () => {
  expect(await splitReminder()).not.toContain("plants?");
  expect(await poll(start + 2 * minute - 1)).toBe(0);
  expect(await poll(start + 2 * minute)).toBe(1);
  expect(await poll(start + 4 * minute)).toBe(1);
  expect(send.mock.calls.map(([body]) => body)).toEqual([
    "Time to water your plants.",
    "Time to water your plants.",
  ]);
});

const shortReplies = [
  shortRetraction,
  "nvm",
  "Actually nvm",
  "Never mind",
  "cancel it, thanks",
  "scratch that",
];

it.each(shortReplies)("retracts the latest series for “%s”", async (text) => {
  await splitReminder(stretch);
  expect(await phone(text)).toMatch(/cancel/i);
  expect(await web("My reminders")).not.toContain("water my plants");
  expect(await poll(start + 2 * minute)).toBe(1);
  expect(send.mock.calls[0][0]).toBe("Time to stretch.");
});

it.each(shortReplies)("requires the exact receipt for “%s”", async (text) => {
  await splitReminder();
  update((db) => {
    db.messages.at(-1)!.text += " Anything else?";
  });
  await phone(text);
  expect(await poll(start + 2 * minute)).toBe(1);
});

it("resolves a watering paraphrase after the previous version’s clarification", async () => {
  await splitReminder(stretch);
  // Replay the old conversation without processing the retraction again.
  acceptedPhoneReply(inbound(shortRetraction).photonId, oldQuestion);
  expect(await phone(wateringAnswer)).toMatch(/cancel/i);
  expect(await web("My reminders")).not.toContain("water my plants");
  expect(await poll(start + 2 * minute)).toBe(1);
  expect(send.mock.calls[0][0]).toBe("Time to stretch.");
});

it.each([
  "duplicate title",
  "standalone answer",
  "missing prompt",
  "stale prompt",
  "unrelated prompt",
  "unrelated request",
  "competing decision",
])("never guesses a watering cancellation with %s", async (reason) => {
  const duplicate = reason === "duplicate title";
  await splitReminder(duplicate ? waterRequest : undefined);
  if (reason !== "standalone answer") {
    const request = inbound(
      reason === "unrelated request" ? "Help" : shortRetraction,
    );
    if (reason !== "missing prompt")
      acceptedPhoneReply(
        request.photonId,
        reason === "unrelated prompt" ? "Which appointment?" : oldQuestion,
      );
  }
  if (reason === "stale prompt") vi.setSystemTime(start + 6 * minute);
  if (reason === "competing decision")
    update((db) => {
      db.careDialog = {
        id: "visit",
        at: new Date().toISOString(),
        stage: "slot",
      };
    });
  const before = read().careDialog;
  await phone(wateringAnswer);
  expect(read().careDialog).toEqual(before);
  const delivered = await poll(Math.max(Date.now(), start + 2 * minute));
  expect(delivered).toBe(duplicate ? 2 : 1);
});

it("never retargets a reply to the receipt of an already canceled reminder", async () => {
  await splitReminder();
  const parentMessageId = read().messages.at(-1)!.providerId;
  expect(parentMessageId).toBeTruthy();
  expect(await phone("Cancel reminder 1")).toMatch(/cancel/i);
  const latest = inbound(stretch);
  acceptedPhoneReply(latest.photonId, (await chat(stretch, latest))!);
  const text = "Cancel that reminder";
  await chat(text, { ...inbound(text), parentMessageId });
  expect(await web("My reminders")).toContain("stretch");
  expect(await poll(start + 2 * minute + 10_000)).toBe(1);
  expect(send.mock.calls[0][0]).toBe("Time to stretch.");
});

it("preserves a one-time reminder when asked to cancel a recurring one", async () => {
  config.photon.mock = false;
  await phone("Remind me in 2 minutes to stretch");
  await phone("Cancel my recurring reminder to stretch");
  expect(await poll(start + 2 * minute)).toBe(1);
  expect(send.mock.calls[0][0]).toBe("Time to stretch.");
});

it("matches a watering paraphrase without canceling the more recent series", async () => {
  config.photon.mock = false;
  await phone(waterRequest);
  await phone(stretch);
  expect(await phone("Cancel that watering plants one")).toMatch(/cancel/i);
  expect(await poll(start + 2 * minute)).toBe(1);
  expect(send.mock.calls[0][0]).toBe("Time to stretch.");
});

async function replyToCurrentReminderList(count: 1 | 2) {
  const request = inbound(listQuestion);
  const list = await chat(listQuestion, request);
  expect(list).toContain("water my plants");
  if (count === 1) expect(list).toMatch(/^You have one reminder\.\nwater my plants/);
  else expect(list?.match(/^\d+\. /gm)).toHaveLength(count);
  acceptedPhoneReply(request.photonId, list!);
  const parentMessageId = read().messages.at(-1)!.providerId;
  expect(parentMessageId).toBeTruthy();
  const text = "Cancel it";
  return chat(text, { ...inbound(text), parentMessageId });
}

it("asks which reminder when ‘Cancel it’ replies to a verified list of two", async () => {
  await splitReminder(stretch);
  const reply = await replyToCurrentReminderList(2);
  expect(reply).toMatch(/reminder/i);
  expect(reply).toMatch(/which|choose|what number/i);
  expect(await poll(start + 2 * minute)).toBe(2);
});

it("cancels the sole reminder when ‘Cancel it’ replies to its verified list", async () => {
  await splitReminder();
  expect(await replyToCurrentReminderList(1)).toMatch(/cancel/i);
  expect(await web("My reminders")).not.toContain("water my plants");
  expect(await poll(start + 2 * minute)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

it("keeps the cancellation scope when a planner normalizes a numbered request", async () => {
  await phone("Remind me in 2 minutes to stretch");
  const text = "Cancel my recurring reminder 1";
  await tool(text, inbound(text), "Cancel reminder 1");
  expect(await poll(start + 2 * minute)).toBe(1);
});

it("accepts an activity as the answer to a verified list clarification", async () => {
  await splitReminder(stretch);
  const question = await replyToCurrentReminderList(2);
  const previous = read().messages.at(-1)!;
  acceptedPhoneReply(previous.id, question!);
  expect(await phone(wateringAnswer)).toMatch(/canceled/);
  expect(await poll(start + 2 * minute)).toBe(1);
  expect(send.mock.calls[0][0]).toBe("Time to stretch.");
});

it("does not retarget a reply after the list lost an item", async () => {
  await splitReminder(stretch);
  const list = inbound(listQuestion);
  acceptedPhoneReply(list.photonId, (await chat(listQuestion, list))!);
  const parentMessageId = read().messages.at(-1)!.providerId;
  await web("Cancel reminder 1");
  const text = "Cancel it";
  expect(await chat(text, { ...inbound(text), parentMessageId })).toMatch(
    /left them all in place/,
  );
  expect(await poll(start + 2 * minute)).toBe(1);
  expect(send.mock.calls[0][0]).toBe("Time to water your plants.");
});

it.each([
  "Actually, don't cancel it",
  "cancel it if possible",
  "nvm and cancel my visit",
  "what does nvm mean?",
])("does not treat “%s” as a standalone retraction", async (text) => {
  await splitReminder();
  await phone(text);
  expect(await poll(start + 2 * minute)).toBe(1);
});
