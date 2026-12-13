import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { config } from "@/lib/config";
import { read, update, type DB } from "@/lib/store";
import { dispatchDueReminders } from "@/lib/personal/tasks";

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
  if (kind === "interruption") await message("What reminders do I have?");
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
    /No pending/,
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
