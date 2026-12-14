import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SendMessageRequest } from "@photon-ai/api";
import { beforeEach, expect, it, vi } from "vitest";
import { receiveTester } from "@/lib/adapters/tester";
import { converse } from "@/lib/autonomy/assistant";
import { config } from "@/lib/config";
import mail from "@/lib/family/mail.json";
import { ingest } from "@/lib/family/record";
import { startReminderTimer, stopReminderTimer } from "@/lib/personal/timer";
import { read } from "@/lib/store";

const secret = randomBytes(32);
const projectId = "fixture-project";
const pin = { personId: "tester", senderId: "shared-agent", spaceId: "tester-direct" };
const handle = "+12025550123";
const line = "+12025550124";
const sent = vi.fn(async ({ body }: { body: SendMessageRequest }) => ({
  id: randomUUID(), status: "dispatched", content: body.content,
}));

// Keep signature verification, identity pinning, storage, task dispatch and
// reply construction real. No account service, planner or network is needed.
vi.mock("@photon-ai/api", () => ({
  Photon: class { projects = { sendMessage: sent }; },
}));
vi.mock("@/lib/autonomy/assistant", () => ({
  converse: vi.fn().mockRejectedValue(Error("Unexpected planner call")),
}));

beforeEach(() => {
  const saved = { dataDir: config.dataDir, photon: config.photon, traceroot: config.traceroot };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-tester-worker-"));
  const network = vi.fn().mockRejectedValue(Error("Unexpected network call"));
  vi.clearAllMocks();
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date("2026-12-13T20:00:00Z"));
  vi.stubEnv("FLORENCE_TEST_HANDLE", handle);
  vi.stubEnv("FLORENCE_TEST_LINE", line);
  vi.stubEnv("FLORENCE_TEST_SINCE", String(Date.now() - 1000));
  vi.stubEnv("FLORENCE_TEST_SOCKET", path.join(dir, "unused.sock"));
  vi.stubEnv("FLORENCE_TEST_WORKER", "1");
  vi.stubEnv("PHOTON_SENDER_ID", "");
  vi.stubEnv("PHOTON_PAIR_CODE", "");
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_REMINDERS", "1");
  vi.stubEnv("FAMILY_OFFLINE", "1");
  config.dataDir = dir;
  config.traceroot = { enabled: false };
  config.photon = {
    projectId, spaceId: "", apiKey: "fixture", mock: false,
    webhookSecret: "whsec_" + secret.toString("base64"),
  };
  return () => {
    stopReminderTimer();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    Object.assign(config, saved);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
    expect(converse).not.toHaveBeenCalled();
  };
});

function message(text: string, overrides: Partial<typeof pin> & {
  handle?: string; line?: string; parent?: string;
} = {}) {
  const { senderId, personId, spaceId } = { ...pin, ...overrides };
  const origin = { projectId, platform: "imessage" };
  const createdAt = new Date().toISOString();
  return {
    ...origin, id: randomUUID(), status: "received", deletedAt: null, createdAt,
    timestamps: { receivedAt: createdAt }, parentMessageId: overrides.parent,
    space: { ...origin, kind: "direct", id: spaceId, participantIds: [personId, senderId] },
    sentBy: { ...origin, id: personId, handle: overrides.handle ?? handle, kind: "human" },
    receivedBy: { ...origin, id: senderId, handle: overrides.line ?? line, kind: "agent" },
    content: { type: "text", format: "plain", text },
  };
}

function deliver(object: ReturnType<typeof message>, delivery: string = randomUUID(), tamper = false) {
  const raw = JSON.stringify({ type: "message.received", data: { projectId, object } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret)
    .update([delivery, timestamp, raw].join(".")).digest("base64");
  return receiveTester(tamper ? raw + " " : raw, new Headers({
    "webhook-id": delivery,
    "webhook-timestamp": timestamp,
    "webhook-signature": "v1," + signature,
  }));
}

function reply() {
  const body = sent.mock.calls.at(-1)![0].body;
  expect(body).toMatchObject({ senderId: pin.senderId, spaceId: pin.spaceId });
  if (body.content.type !== "text") throw Error("Expected text");
  return body.content.text;
}

it("rejects a bad signature or unrelated phone before learning any identities", async () => {
  expect(await deliver(message("Hello"), randomUUID(), true)).toBe(401);
  const owner = { personId: "owner", spaceId: "owner-direct", handle: "+12025550125" };
  expect(await deliver(message("Hello", owner))).toBe(204);
  expect(await deliver(message("Hello", { line: "+12025550126" }))).toBe(204);
  expect(await deliver(message("Hello", { parent: "unknown-thread" }))).toBe(204);
  expect(sent).not.toHaveBeenCalled();
  expect(read().photonSpace).toBeUndefined();
  expect(read().messages).toHaveLength(0);
});

it("pins before the first reply and admits neither duplicate messages nor reused webhook IDs", async () => {
  const first = message("Hi Florence!");
  const delivery = randomUUID();
  expect(await deliver(first, delivery)).toBe(204);
  expect(read().photonSpace).toEqual(pin);
  expect(reply()).toMatch(/fictional family/i);
  expect(sent.mock.calls[0][0].body.parentMessageId).toBe(first.id);
  expect(read().messages).toMatchObject([
    { direction: "in", id: first.id, photonOrigin: { ...pin, projectId } },
    { direction: "out", replyTo: first.id, mocked: false, providerId: expect.any(String) },
  ]);
  await deliver(first, delivery);
  await deliver(first);
  await deliver(message("Help"), delivery);
  expect(sent).toHaveBeenCalledTimes(1);
  expect(read().messages).toHaveLength(2);
});

it("rejects a changed human, agent or space even if both handles still match", async () => {
  await deliver(message("Hello"));
  const snapshot = read();
  for (const change of [
    { personId: "other-person" }, { senderId: "other-sender" }, { spaceId: "other-space" },
    { parent: "owner-message" },
  ]) expect(await deliver(message("Help", change))).toBe(204);
  expect(read()).toEqual(snapshot);
  expect(sent).toHaveBeenCalledTimes(1);
});

it.each(["Gmail", "Google Drive", "Google Calendar"])(
  "keeps requests for the owner's %s out of the planner and account tools",
  async service => {
    await deliver(message("Read the owner's " + service));
    expect(sent).toHaveBeenCalledTimes(1);
    expect(reply()).toMatch(/doesn.t connect to personal accounts/i);
    expect(read().runs).toHaveLength(0);
  },
);

it("answers from the isolated synthetic record and accepts its own reply thread", async () => {
  for (const item of mail) await ingest(item, "me", false);
  await deliver(message("What’s coming up for Maya?"));
  expect(reply()).toMatch(/Demo family.*Dec 16/i);
  const parent = read().messages.at(-1)!.providerId!;
  await deliver(message("What do I owe?", { parent }));
  expect(sent).toHaveBeenCalledTimes(2);
  expect(reply()).toMatch(/Demo family.*\$45\.00/i);
  expect(reply()).toContain("BS-105");
  expect(read().runs).toHaveLength(0);
});

it("sends a due reminder once on the pinned tester line with the worker timer", async () => {
  startReminderTimer();
  const first = message("Remind me in 1 minute to water the plants");
  await deliver(first);
  expect(reply()).toMatch(/water the plants/i);
  await vi.advanceTimersByTimeAsync(59_000);
  expect(sent).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(31_000);
  expect(sent).toHaveBeenCalledTimes(2);
  expect(reply()).toMatch(/water the plants/i);
  expect(sent.mock.calls[1][0].body.parentMessageId).toBeUndefined();
});
