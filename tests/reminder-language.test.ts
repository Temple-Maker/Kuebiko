import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import {
  dispatchDueReminders,
  handleScheduleTool,
  handleTaskText,
} from "@/lib/personal/tasks";
import { update } from "@/lib/store";

const start = Date.parse("2026-12-13T20:00:00Z");
const paired = { personId: "parent", senderId: "florence", spaceId: "family" };
const send = vi.fn<(body: string, id: string) => Promise<boolean>>();
const request =
  "By the way, can you set a reminder for me to stretch every like 1 minute?";
const plan = {
  title: "stretch",
  start: "",
  repeat: "every like 1 minute",
  end: "",
};
const label = /\bevery (?:1 )?minute\b/i;

beforeEach(() => {
  const { dataDir, photon } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reminder-language-"));
  config.dataDir = dir;
  config.photon = {
    mock: false,
    projectId: "test",
    spaceId: paired.spaceId,
    apiKey: "",
    webhookSecret: "",
  };
  vi.stubEnv("PHOTON_SENDER_ID", paired.senderId);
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
    Object.assign(config, { dataDir, photon });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

function inbound(text: string) {
  const photonId = randomUUID();
  const sentAt = new Date().toISOString();
  update((db) => {
    db.messages.push({
      id: photonId,
      channel: "photon",
      direction: "in",
      at: sentAt,
      photonOrigin: { ...paired, projectId: config.photon.projectId, sentAt },
      text,
    });
  });
  return { by: "photon", sentAt, photonId };
}

const phone = (text: string) => handleTaskText(text, inbound(text));
function poll(seconds: number) {
  vi.setSystemTime(start + seconds * 1000);
  return dispatchDueReminders(send);
}

describe.each(["direct", "planner"])("%s reminder language", (route) => {
  function submit(text: string, proposed = plan) {
    const source = inbound(text);
    return route === "direct"
      ? handleTaskText(text, source)
      : handleScheduleTool(text, source, proposed);
  }

  it("shows a clean cadence, repeats at 60 and 120 seconds, then cancels", async () => {
    const receipt = await submit(request);
    expect(receipt).toContain("stretch");
    expect(receipt).toMatch(label);
    expect(receipt).not.toMatch(/by the way|\blike\b/i);
    for (const due of [60, 120]) {
      expect(await poll(due - 0.001)).toBe(0);
      expect(await poll(due)).toBe(1);
    }
    const list = await phone("My reminders");
    expect(list).toMatch(/^You have one reminder\.\nstretch\b/);
    expect(list).toMatch(label);
    expect(list).not.toMatch(/\blike\b/i);
    expect(await phone("Cancel reminder 1")).toMatch(/cancel/i);
    expect(await phone("My reminders")).not.toContain("stretch");
    expect(await poll(180)).toBe(0);
    expect(send.mock.calls.map(([body]) => body)).toEqual([
      "Time to stretch.",
      "Time to stretch.",
    ]);
  });

  it.each([
    "BTW, can you remind me to stretch every like 1 minute?",
    "also wondering if you could remind me to stretch every like 1 minute?",
    "hey Florence, please remind me to stretch every like 1 minute",
    "uh, remind me to stretch every like 1 minute",
  ])("understands the opening phrase in “%s”", async (text) => {
    expect(await submit(text)).toMatch(label);
    expect(await poll(60)).toBe(1);
    expect(send.mock.calls[0][0]).toBe("Time to stretch.");
  });

  it("preserves the full activity, including 'about' inside the title", async () => {
    const title = "call my friend about the meeting";
    await submit(request.replace("stretch", title), { ...plan, title });
    expect(await poll(60)).toBe(1);
    expect(send.mock.calls[0][0]).toBe(
      "Time to call your friend about the meeting.",
    );
  });

  it.each(["for 2 times", "for 3 minutes"])(
    "keeps the delayed start and stops %s",
    async (end) => {
      const text =
        "BTW, remind me in 2 minutes to stretch, then every like 1 minute " +
        end;
      await submit(text, { ...plan, start: "in 2 minutes", end });
      expect(await poll(60)).toBe(0);
      expect(await poll(120)).toBe(1);
      expect(await poll(180)).toBe(1);
      expect(await poll(240)).toBe(0);
      expect(await phone("My reminders")).not.toContain("stretch");
    },
  );

  it.each([
    "By the way, don’t remind me to stretch every like 1 minute",
    "The email says “" + request + "”",
    "“" + request + "”",
    "BTW, if I am home, remind me to stretch every like 1 minute",
    "also wondering if you could remind me to stretch every like 1 minute if I am home",
    "uh, remind me to stretch every like 1 minute and book a visit",
    "hey Florence, please remind me every like 1 minute",
  ])("does not schedule from “%s”", async (text) => {
    const before = await phone("My reminders");
    await submit(text);
    expect(await phone("My reminders")).toBe(before);
    expect(await poll(120)).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });
});

it("rejects planner omissions in the title, start, verbatim repeat and limit", async () => {
  const title = "call my friend about the meeting";
  const text =
    "BTW, remind me in 2 minutes to call my friend about the meeting, then every like 1 minute for 2 times";
  const full = { ...plan, title, start: "in 2 minutes", end: "for 2 times" };
  const before = await phone("My reminders");
  for (const proposal of [
    { ...full, title: "call my friend" },
    { ...full, start: "" },
    { ...full, repeat: "every 1 minute" },
    { ...full, end: "" },
  ]) {
    await handleScheduleTool(text, inbound(text), proposal);
    expect(await phone("My reminders")).toBe(before);
  }
  expect(await handleScheduleTool(text, inbound(text), full)).toContain(
    "call your friend about the meeting",
  );
  expect(await poll(120)).toBe(1);
  expect(send.mock.calls[0][0]).toBe(
    "Time to call your friend about the meeting.",
  );
});

it.each([
  ["By the way, remind me to stretch", "When should I remind you to stretch?"],
  [
    "btw, remind me in 10 minutes",
    "What should I remind you about in 10 minutes?",
  ],
])("asks only for the missing detail in “%s”", async (text, question) => {
  const before = await phone("My reminders");
  expect(await phone(text)).toBe(question);
  expect(await phone("My reminders")).toBe(before);
  expect(await poll(600)).toBe(0);
});

it.each([
  "Great, can you",
  "Thanks! Could you",
  "Perfect. Would you",
  "Okay so can you",
  "Hey Florence, thanks. Can you",
  "Sounds good, will you",
  "That’s helpful! Please",
])("honors a separate request after %s", async (opening) => {
  const text =
    opening + " set a reminder for me to water plants every 2 minutes";
  const receipt = await phone(text);
  expect(receipt).toContain("water plants every 2 minutes");
  expect(await poll(119)).toBe(0);
  expect(await poll(120)).toBe(1);
  expect(await poll(240)).toBe(1);
  expect(await phone("Thanks, cancel the reminder to water plants")).toContain(
    "I canceled",
  );
  expect(await poll(360)).toBe(0);
});

it.each([
  "Great, if I get home, can you",
  "Great, don’t",
  "Okay, maybe",
  "Sounds good, but do not",
  "He said thanks, please",
  "Thank you for the example: can you",
  "If you can, please",
])(
  "never drops a condition, instruction or quotation in %s",
  async (opening) => {
    await phone(
      opening + " set a reminder for me to water plants every 2 minutes",
    );
    expect(await poll(120)).toBe(0);
  },
);
