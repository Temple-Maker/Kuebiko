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
  vi.mocked(think).mockReset();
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
import { think } from "@/lib/autonomy/model";
vi.mock(import("@/lib/autonomy/model"), async (original) => ({
  ...(await original()),
  think: vi.fn(),
  metric: vi.fn(),
}));
function requestList(scope: string, count = "") {
  vi.stubEnv("OPENAI_API_KEY", "offline");
  const args = { scope, count };
  vi.mocked(think).mockResolvedValueOnce({
    args,
    usage: { input_tokens: 100, output_tokens: 20 },
    text: "",
    call: {
      type: "function_call",
      name: "read_organizer",
      call_id: "list",
      arguments: JSON.stringify(args),
    },
  });
}

async function setup() {
  for (const [i, t] of [
    "stretch",
    "wash dishes",
    "take a walk",
    "read",
    "buy milk",
  ].entries()) {
    vi.advanceTimersByTime(1000);
    await message("Remind me in 10 minutes to " + t);
    await message("Cancel reminder " + (i + 1));
  }
  for (const t of [
    "check the oven every minute",
    "walk the dog every 2 minute",
    "sort papers every hour",
  ]) {
    vi.advanceTimersByTime(1000);
    await message("Remind me to " + t);
  }
  expect(timers().length).toBe(8);
}
const states = () =>
  timers()
    .slice(5)
    .map((r) => r.status);

it("keeps the exact remaining scope after a selection and stops every repeat without a second write", async () => {
  await setup();
  const q = await message("Cancel my reminders.");
  expect(q.text).toMatch(/6\. check the oven/);
  expect(q.text).toContain("every 2 minutes");
  await message("6");
  expect(states()).toEqual(["canceled", "scheduled", "scheduled"]);
  const id = randomUUID();
  const receipt = await message(
    "Cancel the rest as well",
    undefined,
    Date.now(),
    id,
  );
  expect(receipt.text).toContain("I canceled 2 reminders.");
  expect(receipt.text).toContain("no active reminders");
  expect(states()).toEqual(["canceled", "canceled", "canceled"]);
  await message("Cancel the rest as well", undefined, Date.now(), id);
  vi.advanceTimersByTime(4000000);
  const send = vi.fn(async () => true);
  expect(await dispatchDueReminders(send)).toBe(0);
  expect(send).not.toHaveBeenCalled();
  expect(think).not.toHaveBeenCalled();
});

it("continues by stable numbers, without accepting a number outside the offered set", async () => {
  await setup();
  await message("Cancel my reminders.");
  await message("6");
  await message("7");
  expect(states()).toEqual(["canceled", "canceled", "scheduled"]);
  await message("8");
  expect(states()).toEqual(["canceled", "canceled", "canceled"]);
});

it.each([
  "7 and 8",
  "Cancel 7, 8",
  "Both of them",
  "The rest too",
  "Stop the remaining reminders",
  "Cancel all of them please",
])("handles a clear group selection %s", async (text) => {
  await setup();
  await message("Cancel my reminders.");
  await message("6");
  await message(text);
  expect(states()).toEqual(["canceled", "canceled", "canceled"]);
});
it.each([
  "8 and 9",
  "Don't cancel the rest",
  "All except number 8",
  "None of them",
  "Cancel the rest if it rains",
  "Cancel the rest and email me",
  "Never mind",
])("leaves an unclear or conditional group alone %s", async (text) => {
  await setup();
  await message("Cancel my reminders.");
  await message("6");
  await message(text);
  expect(states()).toEqual(["canceled", "scheduled", "scheduled"]);
});
it.each([
  "old",
  "other topic",
  "wrong thread",
  "failed",
  "changed",
  "different owner",
])("cannot re-target a selection after %s", async (kind) => {
  await setup();
  const question = await message("Cancel my reminders.");
  await message("6");
  if (kind === "old") vi.advanceTimersByTime(301000);
  if (kind === "other topic") await message("My tasks");
  update((db) => {
    if (kind === "failed") db.messages.at(-1)!.failed = true;
    if (kind === "different owner")
      db.photonSpace = { ...pin, personId: "someone" };
    if (kind === "changed")
      (
        db as DB & { personal: { reminders: { changedBy?: string }[] } }
      ).personal.reminders[6].changedBy = "revision";
  });
  await message(
    "Cancel the rest as well",
    kind === "wrong thread" ? question.providerId : undefined,
  );
  expect(states()).toEqual(["canceled", "scheduled", "scheduled"]);
});
it("supports an explicit all without a prior list", async () => {
  await setup();
  await message("Please cancel all my reminders.");
  expect(states()).toEqual(["canceled", "canceled", "canceled"]);
});
it("allows a model-chosen read on new wording and recalls earlier items only with the verified list", async () => {
  await setup();
  const before = timers();
  requestList("active_reminders");
  const a = await message("Can you give me the list of reminders I’ve set up?");
  expect(a.text).toMatch(/^Reminders\n6\./);
  requestList("first_reminders", "5");
  const history = await message("What were the first five?");
  expect(history.text).toContain("Reminder history · First 5");
  expect(history.text).toContain("stretch");
  expect(history.text).toContain("buy milk");
  expect(history.text).not.toContain("sort papers");
  expect(timers()).toEqual(before);
  expect(vi.mocked(think).mock.calls.at(-1)?.[1]).not.toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        content: expect.stringContaining("Reminders\n6."),
      }),
    ]),
  );
});
