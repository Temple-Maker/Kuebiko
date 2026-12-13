import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { config } from "@/lib/config";
import { read, update, type DB } from "@/lib/store";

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
const minute = 60_000;
const request = "Remind me to call the vet";
const aside = "Show my reminders";
const answer = "In 20 minutes";
type Timer = { text: string; status: string; due: number };
const timers = () =>
  (read() as DB & { personal?: { reminders: Timer[] } }).personal?.reminders ?? [];

beforeEach(() => {
  const { dataDir, photon } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "reminder-aside-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_READ_RECEIPTS", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("TRACEROOT_ENABLED", "false");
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
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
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
  const id = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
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
  const reply = read().messages.find((m) => m.replyTo === messageId);
  expect(reply).toMatchObject({
    direction: "out", channel: "photon", mocked: false,
  });
  expect(reply?.providerId).toBeTruthy();
  return reply!;
}

async function interruptedBy(text = aside) {
  const before = timers();
  const question = await message(request);
  vi.setSystemTime(clock + minute);
  const list = await message(text);
  expect(timers()).toEqual(before);
  vi.setSystemTime(clock + 2 * minute);
  return { question, list };
}

it.each(["empty", "nonempty"])(
  "resumes the original question once when the reminder list is %s",
  async (kind) => {
    if (kind === "nonempty")
      await message("Remind me in 45 minutes to stretch");
    const before = timers();
    expect(before).toHaveLength(kind === "empty" ? 0 : 1);
    const { question, list } = await interruptedBy();
    if (before.length) expect(list.text).toContain(before[0].text);
    const id = randomUUID();
    const sent = Date.now();
    await message(answer, question.providerId, sent, id);
    expect(timers()).toMatchObject([
      ...before,
      { text: "call the vet", status: "scheduled", due: sent + 20 * minute },
    ]);
    const scheduled = timers();
    vi.setSystemTime(sent + 1000);
    await message(answer, question.providerId, sent, id);
    await message("In 30 minutes", question.providerId);
    expect(timers()).toEqual(scheduled);
  },
);

it("keeps the original deadline when the answer supplies the activity", async () => {
  const question = await message("Can you remind me in 15 minutes?");
  vi.setSystemTime(clock + minute);
  await message("What reminders do I have?");
  vi.setSystemTime(clock + 2 * minute);
  await message("To turn off the oven.", question.providerId);
  expect(timers()).toMatchObject([
    { text: "turn off the oven", status: "scheduled", due: clock + 15 * minute },
  ]);
});

it("does not revive an older copy of the same question", async () => {
  const earlier = await message(request);
  vi.setSystemTime(clock + 1000);
  const { question } = await interruptedBy();
  expect(question.text).toBe(earlier.text);
  await message(answer, earlier.providerId);
  expect(timers()).toEqual([]);
});

it("does not treat a previous receipt as an open question", async () => {
  const receipt = await message("Remind me in 45 minutes to stretch");
  const before = timers();
  expect(before).toHaveLength(1);
  await message(aside);
  await message("Actually, in 30 minutes", receipt.providerId);
  expect(timers()).toEqual(before);
});

it.each([
  "no parent", "list parent", "unknown parent", "local question ID",
  "tasks list", "other topic", "multiple asides", "expired question",
  "answer sent before list",
])("does not resume after %s", async (kind) => {
  const topic = kind === "tasks list" ? "Show my tasks"
    : kind === "other topic" ? "Help" : aside;
  const { question, list } = await interruptedBy(topic);
  if (kind === "multiple asides") await message(aside);
  if (kind === "expired question") vi.setSystemTime(clock + 5 * minute + 1);
  let parent = question.providerId;
  if (kind === "no parent") parent = undefined;
  if (kind === "list parent") parent = list.providerId;
  if (kind === "unknown parent") parent = randomUUID();
  if (kind === "local question ID") parent = question.id;
  const sent = kind === "answer sent before list" ? clock + 1000 : Date.now();
  await message(answer, parent, sent);
  expect(timers()).toEqual([]);
});

it.each([
  "changed question", "changed list", "changed list request", "wrong list link",
  "missing question origin", "missing list origin", "other owner", "other line",
  "failed question", "mock list", "missing list provider", "duplicate provider",
  "list predates question", "reply predates list request",
])("rejects unverified reminder history with %s", async (kind) => {
  const { question } = await interruptedBy();
  update((db) => {
    const [ask, prompt, lookup, list] = db.messages;
    if (kind === "changed question") prompt.text += " Another question?";
    if (kind === "changed list") list.text += " Another item.";
    if (kind === "changed list request") lookup.text = "Show my tasks";
    if (kind === "wrong list link") list.replyTo = ask.id;
    if (kind === "missing question origin") delete ask.photonOrigin;
    if (kind === "missing list origin") delete lookup.photonOrigin;
    if (kind === "other owner") ask.photonOrigin!.personId = "other";
    if (kind === "other line") lookup.photonOrigin!.senderId = "other";
    if (kind === "failed question") prompt.failed = true;
    if (kind === "mock list") list.mocked = true;
    if (kind === "missing list provider") delete list.providerId;
    if (kind === "duplicate provider") list.providerId = prompt.providerId;
    if (kind === "list predates question")
      lookup.photonOrigin!.sentAt = new Date(clock - 1000).toISOString();
    if (kind === "reply predates list request")
      list.at = new Date(clock + 1000).toISOString();
  });
  await message(answer, question.providerId);
  expect(timers()).toEqual([]);
});
