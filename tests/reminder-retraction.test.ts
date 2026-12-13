import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { sendPhoton } from "@/lib/adapters/photon";
import { config } from "@/lib/config";
import { dispatchDueReminders, handleTaskText } from "@/lib/personal/tasks";
import { read, update } from "@/lib/store";

vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = {
      sendMessage: async () => ({ id: randomUUID(), status: "dispatched" }),
    };
  },
}));

const start = Date.parse("2026-12-13T20:00:00Z");
const pin = { personId: "parent", senderId: "florence", spaceId: "family" };
const retract = "Actually, nevermind, can you cancel the reminder?";
const send = vi.fn(async (body: string, id: string) => {
  await sendPhoton(body, id);
  const row = read().messages.find((m) => m.id === id);
  return !!row?.providerId && row.mocked === false && !row.failed;
});

beforeEach(() => {
  const { dataDir, photon } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reminder-retraction-"));
  config.dataDir = dir;
  config.photon = {
    mock: false,
    projectId: "test",
    spaceId: pin.spaceId,
    apiKey: "offline",
    webhookSecret: "",
  };
  const network = vi.fn<typeof fetch>().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "0");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  send.mockClear();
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

function inbound(text: string, personId = pin.personId) {
  const photonId = randomUUID();
  const sentAt = new Date().toISOString();
  update((db) => {
    db.messages.push({
      id: photonId,
      direction: "in",
      channel: "photon",
      text,
      at: sentAt,
      photonOrigin: {
        ...pin,
        personId,
        projectId: config.photon.projectId,
        sentAt,
      },
    });
  });
  return { by: "photon", sentAt, photonId };
}

async function create(text: string) {
  const source = inbound(text);
  const receipt = await handleTaskText(text, source);
  expect(receipt).toMatch(/remind/i);
  await sendPhoton(receipt!, "reply-" + randomUUID(), {
    replyTo: source.photonId,
  });
}

async function firstAlert() {
  await create("Remind me to water plants every 2 minutes");
  vi.setSystemTime(start + 120_000);
  expect(await dispatchDueReminders(send)).toBe(1);
  expect(read().messages.at(-1)).toMatchObject({
    id: expect.stringMatching(/^reminder_/),
    providerId: expect.any(String),
    direction: "out",
    text: expect.stringMatching(/water plants/i),
    mocked: false,
  });
  vi.setSystemTime(start + 130_000);
}

function nextAlert() {
  vi.setSystemTime(start + 240_000);
  return dispatchDueReminders(send);
}

it.each([
  retract,
  "On second thought, could you cancel that reminder?",
  "Oh, actually, never mind. Please stop the repeating reminder.",
  "Great! Actually nvm, can you stop reminding me to water plants?",
])("stops the series after its first accepted alert for “%s”", async (text) => {
  await firstAlert();
  const source = inbound(text);
  expect(await handleTaskText(text, source)).toMatch(/cancel.*water plants/i);
  await handleTaskText(text, source);
  expect(await nextAlert()).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
});

it("asks which reminder after an alert when multiple series are active", async () => {
  await create("Remind me to stretch every 4 minutes");
  await firstAlert();
  const reply = await handleTaskText(retract, inbound(retract));
  expect(reply).toMatch(/which reminder/i);
  expect(reply).toContain("stretch");
  expect(reply).toContain("water plants");
  expect(await nextAlert()).toBe(2);
});

it("never applies a replayed cancellation to a newly created series", async () => {
  await firstAlert();
  const source = inbound(retract);
  expect(await handleTaskText(retract, source)).toMatch(/cancel/i);
  await create("Remind me to stretch every minute");
  await handleTaskText(retract, source);
  expect(await nextAlert()).toBe(1);
  expect(send.mock.calls[1][0]).toMatch(/stretch/i);
});

it.each(["unsigned", "switched owner"])("rejects cancellation (%s)", async (kind) => {
  await firstAlert();
  const personId = kind === "unsigned" ? pin.personId : "other";
  update((db) => {
    db.photonSpace = { ...pin, personId };
  });
  const source = inbound(retract, personId);
  if (kind === "unsigned")
    update((db) => {
      delete db.messages.at(-1)!.photonOrigin;
    });
  await handleTaskText(retract, source);
  update((db) => {
    db.photonSpace = pin;
  });
  expect(await nextAlert()).toBe(1);
  expect(send.mock.calls[1][0]).toMatch(/water plants/i);
});

it.each([
  "Actually, nevermind, can you cancel the reminder if it rains?",
  "On second thought, don't cancel that reminder.",
  "Oh, actually, never mind. Please don't stop the repeating reminder.",
  "Actually, nevermind, can you cancel the appointment?",
  "The email says “" + retract + "”",
])("leaves the next occurrence intact for “%s”", async (text) => {
  await firstAlert();
  await handleTaskText(text, inbound(text));
  expect(await nextAlert()).toBe(1);
  expect(send.mock.calls[1][0]).toMatch(/water plants/i);
});
