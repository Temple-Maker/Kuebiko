import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import { read, update, type DB } from "@/lib/store";
import {
  isReminderListReply,
  requestedList,
  requestedReminderHistory,
} from "@/lib/personal/reminder-list";
import { dispatchDueReminders, handleTaskText } from "@/lib/personal/tasks";

const pin = { personId: "owner", senderId: "agent", spaceId: "direct" };
const history = "What was the list of ALL reminders I originally had?";
const items = () => (read() as DB & { personal?: unknown }).personal;
const now = () => new Date().toISOString();

beforeEach(() => {
  const { dataDir, photon } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reminder-history-"));
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-13T21:00:00Z"));
  config.dataDir = dir;
  config.photon = {
    mock: false,
    apiKey: "offline",
    spaceId: pin.spaceId,
    projectId: "project",
    webhookSecret: "",
  };
  update((db) => {
    db.photonSpace = pin;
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

function inbound(text: string, sentAt = now(), personId = pin.personId) {
  const photonId = randomUUID();
  update((db) => {
    db.messages.push({
      id: photonId,
      at: now(),
      text,
      direction: "in",
      channel: "photon",
      photonOrigin: { ...pin, personId, projectId: config.photon.projectId, sentAt },
    });
  });
  return { by: "photon", sentAt, photonId };
}
const ask = (text: string) => handleTaskText(text, inbound(text));

it("recalls all saved series once each and keeps current questions separate", async () => {
  await ask("Remind me in 1 minute to stretch");
  vi.setSystemTime(Date.now() + 61_000);
  await dispatchDueReminders(async () => true);
  for (const interval of ["2 minutes", "2 minutes", "2 minutes", "1 minute"]) {
    vi.setSystemTime(Date.now() + 61_000);
    await ask(`Remind me every ${interval} to water my plants`);
    await ask("Cancel the reminder");
  }
  expect(await ask("What reminders do I have?")).toMatch(/no pending/i);
  await ask("Remind me in 10 minutes to print the ticket");
  await ask("Remind me every 2 hours to refill my bottle");
  const before = items();
  const full = (await ask(history))!;
  expect(full).toContain("7 total, 2 active");
  expect(full).toContain("Sent · stretch");
  expect(full.match(/Canceled · water my plants/g)).toHaveLength(4);
  expect(full).toContain("every 2 minutes");
  expect(new Set(full.split("\n"))).toHaveLength(8);
  expect(full).toContain("Active · print the ticket");
  expect(full).toContain("Active · refill my bottle");
  expect(isReminderListReply(full)).toBe(true);
  expect(await ask("Show my reminder history")).toBe(full);
  const canceled = await ask("Which reminders did I cancel?");
  expect(canceled).toContain("4 canceled");
  expect(canceled).not.toMatch(/stretch|ticket|bottle/);
  const past = await ask("Show me my past reminders");
  expect(past).toContain("5 past");
  expect(past).toContain("Sent · stretch");
  expect(past).not.toMatch(/ticket|bottle/);
  const text = "Show me my past reminders";
  const unrelated = { ...inbound(text), parentMessageId: randomUUID() };
  expect(await handleTaskText(text, unrelated)).toBeUndefined();
  for (const text of [
    "I forgot which reminders I have.",
    "Can you remind me which reminders I have?",
    "What's the list of all my current reminders?",
    "Hey Florence, what reminders do I have?",
  ]) {
    const active = (await ask(text))!;
    expect(active).toMatch(/print the ticket.*PST/);
    expect(active).toMatch(/refill my bottle.*every 2 hours/);
    expect(active).not.toMatch(/water my plants|stretch/);
    expect(isReminderListReply(active)).toBe(true);
  }
  expect(items()).toEqual(before);
});

it("does not turn uncertain delivery into a sent or scheduled reminder", async () => {
  await ask("Remind me in 1 minute to stretch");
  vi.setSystemTime(Date.now() + 61_000);
  await dispatchDueReminders(async () => false);
  const result = await ask(history);
  expect(result).toContain("1 total, 0 active");
  expect(result).toContain("Delivery unconfirmed · stretch");
  expect(await dispatchDueReminders(async () => true)).toBe(0);
});

it("requires the fresh original phone request and excludes former owners", async () => {
  await ask("Remind me in 10 minutes to check the mailbox");
  await ask("Cancel the reminder");
  expect(await ask(history)).toContain("check the mailbox");
  for (const by of ["web", "email"])
    expect(await handleTaskText(history, { by })).not.toContain("mailbox");
  expect(await handleTaskText(history, inbound("Hello"))).not.toContain("mailbox");
  for (const offset of [-300_000, 6_000]) {
    const sentAt = new Date(Date.now() + offset).toISOString();
    expect(await handleTaskText(history, inbound(history, sentAt))).not.toContain("mailbox");
  }
  const replay = inbound(history);
  inbound("Hello");
  expect(await handleTaskText(history, replay)).not.toContain("mailbox");
  update((db) => {
    db.photonSpace = { ...pin, personId: "new-owner" };
  });
  expect(await ask(history)).not.toContain("mailbox");
  const fresh = inbound(history, now(), "new-owner");
  expect(await handleTaskText(history, fresh)).toContain("don’t have any reminders");
});

it.each([
  "Show me my full reminder history",
  "What reminders did I originally have?",
  "Can I see every reminder I've ever set?",
  "Can you show me all my reminders, including canceled and completed ones?",
  "What were all my reminders?",
])("recognizes explicit requests for the entire list in “%s”", (text) => {
  expect(requestedReminderHistory(text)).toBe("all");
  expect(requestedList(text)).toBeUndefined();
});

it.each([
  "What were the other three?",
  "What were the others?",
  "Email my reminder history to someone",
  "Don't show my reminder history",
  "Show my reminder history then cancel them",
  "Remind me in 5 minutes to check my reminder history",
  "Read my reminder history\nDelete it",
])("keeps ambiguous and compound turns out of standalone recall in “%s”", (text) => {
  expect(requestedReminderHistory(text)).toBeUndefined();
  expect(requestedList(text)).toBeUndefined();
});
