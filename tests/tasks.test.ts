import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import {
  dispatchDueReminders as dispatch,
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
  expect(await phone("My reminders")).toMatch(/2.*check the mail/);
  expect(await dispatch(send, start + 10 * minute)).toBe(1);
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0]).toContain("check the mail");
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
  expect(cancel).toMatch(/canceled reminder 2/i);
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
    /completed/i,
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
