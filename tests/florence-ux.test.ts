// Signed phone and web regression scenarios. Use a fixed Pacific clock and isolated delivery.
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { config } from "@/lib/config";
import { read, update, type DB } from "@/lib/store";
import { dispatchDueReminders } from "@/lib/personal/tasks";
import { sendPhoton } from "@/lib/adapters/photon";
import { POST as web } from "@/app/api/chat/route";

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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "florence-ux-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(clock);
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("KUEBIKO_REMINDERS", "1");
  vi.stubEnv("KUEBIKO_ARTIFACTS", "1");
  vi.stubEnv("KUEBIKO_WEB_SEARCH", "0");
  vi.stubEnv("KUEBIKO_WEB_TASKS", "0");
  vi.stubEnv("KUEBIKO_CONTACTS", "");
  vi.stubEnv("KUEBIKO_CAL_EVENT", "");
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

async function viaWeb(text: string) {
  const response = await web(
    new Request("http://localhost/api/chat", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text }),
    }),
  );
  return (await response.json()).reply as string;
}
const alert = async (body: string, id: string) => {
  await sendPhoton(body, id);
  return !!read().messages.find((m) => m.id === id)?.providerId;
};
const tick = (ms: number) => vi.setSystemTime(clock + ms);
const local = (ms: number) =>
  new Date(ms).toLocaleString("en-US", {
    timeZone: "America/Los_Angeles",
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

it.each(["Friday", "on Friday"])(
  "resolves %s to December 18 at 5 pm",
  async (day) => {
    const text = "Remind me to call Mom " + day + " at 5 pm";
    const receipt = await message(text);
    const listing = await message("What reminders do I have?");
    expect(receipt.text).toContain("Fri, Dec 18 at 5:00 PM PST");
    expect(listing.text).toContain("call Mom · Fri, Dec 18 at 5:00 PM PST");
    expect(timers().map((r) => local(r.due))).toEqual([
      local(Date.parse("2026-12-19T01:00:00Z")),
    ]);
  },
);

it("does not turn two requested times into one alert", async () => {
  const reply = await message(
    "Remind me at 8 pm to feed the dog and at 9 pm to close the gate",
  );
  if (!timers().length)
    expect(reply.text).toMatch(/\?|one at a time|separately/i);
  else
    expect(timers().map((r) => r.due)).toEqual([
      clock + 7 * 3600000,
      clock + 8 * 3600000,
    ]);
});

it.each([
  ["inline", "Cancel the reminder"],
  ["fresh", "Cancel the reminder"],
  ["fresh", "Actually, nevermind, can you cancel the reminder?"],
  ["fresh", "Stop"],
])("%s text after a recurring alert — %s", async (mode, text) => {
  await message(
    "Can you set up a reminder to water my plants every 2 minutes?",
  );
  tick(120000);
  expect(await dispatchDueReminders(alert)).toBe(1);
  const first = read().messages.at(-1)!;
  tick(130000);
  const answer = await message(
    text,
    mode === "inline" ? first.providerId : undefined,
  );
  tick(240000);
  const sent = await dispatchDueReminders(alert);
  expect(answer.text).toMatch(/cancel|stopped/i);
  expect(sent).toBe(0);
});

it.each([
  ["for an hour", 0],
  ["for an hour", 7000],
  ["for 3 times", 7000],
] as const)(
  "honors a 20 minute interval %s with %d ms polling delay",
  async (duration, delay) => {
    const answer = await message(
      "Remind me to stretch every 20 minutes " + duration,
    );
    let count = 0;
    for (let i = 1; i <= 3; i++) {
      tick(i * 1200000 + delay);
      count += await dispatchDueReminders(alert);
    }
    expect(answer.text).toContain("every 20 minutes");
    expect(count).toBe(3);
  },
);

it("supports a shared list and explains where to create a reminder", async () => {
  expect(await viaWeb("Add task pick up books")).toContain("pick up books");
  expect((await message("My tasks")).text).toContain("pick up books");
  await message("Complete task 1");
  expect(await viaWeb("My tasks")).toMatch(/no open/i);
  expect(await viaWeb("Remind me tomorrow at 8 am to stretch")).toContain(
    "paired phone",
  );
  await message("Remind me to stretch tomorrow at 8 am");
  expect(await viaWeb("My reminders")).toContain("stretch");
  await viaWeb("Cancel reminder 1");
  expect(timers().at(-1)?.status).toBe("canceled");
});

it("keeps a request to calculate an average out of the location flow", async () => {
  const reply = await viaWeb("Calculate the average of 1.2, 2.5, 4.2");
  expect(reply).toContain("2.63333333");
});

it("keeps a normal editing request out of the PDF flow", async () => {
  const reply = await viaWeb(
    "Please edit this paragraph. " +
      "Please fix the typos and simplify the writing. ".repeat(11),
  );
  expect(reply).not.toContain("one-pager");
});
