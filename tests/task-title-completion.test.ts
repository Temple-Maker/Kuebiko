import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import {
  handleTaskText as chat,
  handleTaskChange,
  handleTaskTool,
} from "@/lib/personal/tasks";
import { update } from "@/lib/store";

const start = Date.parse("2026-12-13T20:00:00Z");
const minute = 60_000;
const paired = { spaceId: "family", personId: "parent", senderId: "florence" };
const reminder = "Remind me in 10 minutes to water the plants";

import { POST } from "@/app/api/chat/route";
async function web(text: string) {
  const result = await POST(
    new Request("https://florence.example/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    }),
  );
  return (await result.json()).reply as string;
}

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

it.each(["web", "phone"])(
  "completes an exact title via %s, without renumbering the list",
  async (channel) => {
    await web("Add task pick up books");
    await phone("Add task pick up books tomorrow");
    const complete = channel === "web" ? web : phone;
    expect(await complete("Done with pick up books")).toContain(
      "checked “pick up books” off",
    );
    expect(await complete("I’m done with  PICK UP   BOOKS!")).toContain(
      "already checked off",
    );
    expect(await web("My tasks")).toBe("Open tasks\n2. pick up books tomorrow");
    expect(await phone("Complete task 2")).toContain("checked");
  },
);
it.each([
  "Complete task Café",
  "finish my task Cafe\u0301",
  "Mark task CAFÉ as done",
  "Check off task café",
])("normalizes title in %s", async (text) => {
  await phone("Add task Café");
  expect(await web(text)).toContain("checked “Café” off");
});
it("requires a stable number even if one duplicate was previously completed", async () => {
  await web("Add task Buy bread");
  await phone("Add task buy  bread!");
  expect(await phone("Done with buy bread")).toMatch(
    /Complete task 1\nComplete task 2/,
  );
  await web("Complete task 1");
  expect(await web("Done with buy bread")).toContain("Complete task 2");
  expect(await phone("My tasks")).toContain("2. buy  bread!");
});
it("never applies an older phone message to a new or replaced title", async () => {
  const text = "Done with pick up books";
  const past = inbound(text);
  vi.setSystemTime(start + minute);
  await web("Add task pick up books");
  expect(await chat(text, past)).toContain("before this task was added");
  const current = inbound(text);
  expect(await chat(text, current)).toContain("checked");
  await web("Add task pick up books");
  await chat(text, current);
  await web(text);
  expect(await phone("My tasks")).toContain("2. pick up books");
});
it("rejects stale reply targets and unauthenticated phone input", async () => {
  await web("Add task buy bread");
  const text = "Done with buy bread";
  await chat(text, { ...inbound(text), parentMessageId: "stale" });
  await chat(text, inbound("Pick another task"));
  expect(await web("My tasks")).toContain("1. buy bread");
});
it.each([
  "Done with buy",
  "Done with buy bread?",
  "I'm not done with buy bread",
  "Done with buy bread and cancel reminder 1",
  "Done with buy bread\nComplete task 1",
  "Done with that reminder",
])("keeps reminders and tasks intact for %s", async (text) => {
  await phone(reminder);
  await web("Add task buy bread");
  await phone(text);
  expect(await web("My tasks")).toContain("1. buy bread");
  expect(await web("My reminders")).toContain("water the plants");
});

it("does not resolve a replay after an ambiguous match or after a replacement", async () => {
  const done = "Done with pick up books";
  await web("Add task pick up books");
  await web("Add task pick up books");
  const first = inbound(done);
  expect(await chat(done, first)).toContain("Complete task 1\nComplete task 2");
  await web("Complete task 1");
  expect(await chat(done, first)).toMatch(/already handled/);
  expect(await phone(done)).toContain("Complete task 2");
  expect(await web("My tasks")).toContain("2. pick up books");
  await web("Complete task 2");
  expect(await phone(done)).toContain("already checked off");
});

it("uses the same exact title on the local fallback and rejects substituted planner targets", async () => {
  await web("Add task pick up books");
  await web("Add task return books");
  const done = "Please mark my task pick up books as finished!";
  expect(
    await handleTaskTool(done, { by: "web" }, "Complete task 2"),
  ).toBeUndefined();
  expect(handleTaskChange(done, { by: "web" })).toContain(
    "checked “pick up books” off",
  );
  expect(await web("My tasks")).toBe("Open tasks\n2. return books");
});

it("enforces the paired owner, channel and signed message age", async () => {
  const done = "Done with pick up books";
  await web("Add task pick up books");
  expect(
    await chat(done, inbound(done, new Date(start - 301_000).toISOString())),
  ).toMatch(/time/);
  expect(await chat(done, { by: "email" })).toMatch(/own chat/);
  update((db) => {
    db.photonSpace = { ...paired, personId: "another" };
  });
  const other = inbound(done);
  update((db) => {
    db.messages.at(-1)!.photonOrigin!.personId = "another";
  });
  expect(await chat(done, other)).not.toContain("pick up books");
  expect(await web("My tasks")).toContain("pick up books");
});

it("leaves calendar, reminder and quoted commands alone even when a task title matches", async () => {
  for (const title of ["my calendar", "this reminder", "pick up books"])
    await web("Add task " + title);
  const before = await web("My tasks");
  for (const text of [
    "Done with my calendar",
    "Done with this reminder",
    "Done with pick up books?",
    "“Done with pick up books”",
    "Done with 'pick up books'",
    "The message says Done with pick up books",
    "Mark task “pick up books” as done",
  ]) {
    expect(await chat(text, { by: "web" }), text).toBeUndefined();
    expect(handleTaskChange(text, { by: "web" }), text).toBeUndefined();
  }
  expect(await web("My tasks")).toEqual(before);
});
