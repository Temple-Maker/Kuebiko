import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { clinic, dispute } from "@/lib/accounts";
import { numberCheckQuestion, phoneQuestion } from "@/lib/autonomy/preflight";
import { current, get, root, save } from "@/lib/autonomy/state";
import { config } from "@/lib/config";
import { read, update, type Approval, type Message, type Run } from "@/lib/store";
import { approvalPrompt } from "@/lib/trust/approvals";

// Leave signature verification, routing and the approval ledger intact.
const launch = vi.hoisted(() =>
  vi.fn(() => {
    throw Error("Unexpected process launch");
  }),
);
vi.mock("node:child_process", () => ({ spawn: launch, execFile: launch }));
const listMessages = vi.hoisted(() => vi.fn());
vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = {
      listMessages,
      sendMessage: async () => ({ id: randomUUID(), status: "dispatched" }),
    };
  },
}));

const secret = randomBytes(24);
const pin = { personId: "human", senderId: "agent", spaceId: "direct" };
const projectId = "project";
const at = (ms = 0) => new Date(Date.now() + ms).toISOString();
const sent = (id: string, text: string, ms: number): Message => ({
  id: "local-" + id,
  providerId: id,
  text,
  at: at(ms),
  direction: "out",
  channel: "photon",
  mocked: false,
});

beforeEach(() => {
  const { dataDir, photon, notte } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-threads-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T21:00:00Z"));
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  launch.mockClear();
  listMessages.mockClear();
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("KUEBIKO_WEB_TASKS", "1");
  vi.stubEnv("NOTTE_PAUSED", "0");
  vi.stubEnv("OPENAI_API_KEY", "");
  config.dataDir = dir;
  config.notte = { ...notte, apiKey: "offline" };
  config.photon = {
    mock: false,
    apiKey: "offline",
    projectId,
    spaceId: pin.spaceId,
    webhookSecret: "whsec_" + secret.toString("base64"),
  };
  update((db) => {
    db.photonSpace = pin;
    db.messages.push({
      ...sent("old", phoneQuestion, -20_000),
      phoneOffer: { host: "office.example.org", number: "(202) 555-0111" },
    });
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    Object.assign(config, { dataDir, photon, notte });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
  };
});

async function reply(parentMessageId: string, text?: string) {
  const messageId = randomUUID();
  const body = JSON.stringify({
    type: "message.received",
    data: {
      projectId,
      object: {
        id: messageId,
        parentMessageId,
        platform: "imessage",
        createdAt: at(),
        space: { id: pin.spaceId, kind: "direct", participantIds: [pin.personId, pin.senderId] },
        receivedBy: { id: pin.senderId, kind: "agent" },
        sentBy: { id: pin.personId, kind: "human" },
        content:
          text === undefined
            ? { type: "reaction", kind: "native", reaction: "like" }
            : { type: "text", format: "plain", text },
      },
    },
  });
  const id = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret)
    .update([id, timestamp, body].join("."))
    .digest("base64");
  const response = await POST(
    new Request("https://app.example.org/api/photon/webhook", {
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
  expect(read().messages.some((m) => m.id === messageId && m.direction === "in")).toBe(true);
  return messageId;
}

function pending(patch: Partial<Message> = {}) {
  const run: Run = {
    id: "run",
    userId: "me",
    status: "waiting_approval",
    choreId: dispute,
    startedAt: at(-10_000),
    steps: [],
  };
  const item: Approval = {
    id: "apr_123456789abc",
    runId: run.id,
    action: "dispute",
    payee: clinic,
    amountUsd: 0,
    reason: "test",
    status: "pending",
    createdAt: at(-5000),
    expiresAt: at(60_000),
  };
  update((db) => {
    db.runs.push(run);
    db.approvals.push(item);
    db.messages.push({
      ...sent("current", approvalPrompt(item, run), -4000),
      notification: { purpose: "approval", runId: run.id },
      ...patch,
    });
  });
}

it("records the webhook source on a signed thumbs-up to the phone offer", async () => {
  const id = await reply("old");
  expect(read().messages.find((m) => m.id === id)).toMatchObject({
    reactionSource: "webhook",
    reactionTo: "old",
    privateKind: "reaction",
  });
});

it("returns the clinic number directly from a signed webhook without polling or approving anything", async () => {
  update((db) => {
    db.messages[0].text = numberCheckQuestion;
  });
  pending();
  const id = await reply("old");
  const { messages, approvals } = read();
  expect(messages.find((m) => m.id === id)).toMatchObject({
    reactionSource: "webhook",
    reactionTo: "old",
  });
  expect(messages[0].phoneOffer?.answeredAt).toBe(at());
  expect(messages.at(-1)).toMatchObject({
    direction: "out",
    privateKind: "reaction",
    text: expect.stringContaining("(202) 555-0111"),
    providerId: expect.any(String),
  });
  expect(approvals[0].status).toBe("pending");
  expect(listMessages).not.toHaveBeenCalled();
});

it.each(["yes", "no"])(
  "never applies a fresh %s on an older question to a new approval",
  async (text) => {
    pending();
    await reply("old", text);
    expect(read().approvals[0].status).toBe("pending");
  },
);

it.each([
  ["unrelated reply", { notification: undefined, text: "Here are the opening hours." }],
  ["different run", { notification: { purpose: "approval", runId: "previous" } }],
  ["edited question", { text: "May I continue?" }],
  ["failed delivery", { failed: true }],
] as const)("rejects a threaded yes on the latest message for a %s", async (_, patch) => {
  pending(patch);
  await reply("current", "yes");
  expect(read().approvals[0].status).toBe("pending");
});

it.each([
  ["yes", "approved"],
  ["no", "denied"],
])("binds a current %s to the signed reply", async (text, status) => {
  pending();
  const photonReplyId = await reply("current", text);
  expect(read().approvals[0]).toMatchObject({ status, decidedBy: "photon", photonReplyId });
});

it("keeps a different website awaiting confirmation when yes replies to an older question", async () => {
  const meta = { id: "web_12345678abcd", by: "photon", started: Date.now() - 3000 };
  const url = "https://museum.example.org/visit";
  const detail = "I found " + url + "\nIs that the right place?";
  const dir = path.join(root(), meta.id);
  save(root(), "current.json", meta);
  save(dir, "request.json", { ...meta, url, goal: "Find opening hours", intent: "read" });
  save(dir, "status.json", {
    status: "needs_input",
    question: "site",
    detail,
    host: new URL(url).hostname,
    events: 0,
    at: Date.now() - 2000,
  });
  update((db) => db.messages.push(sent("site", detail, -1000)));
  await reply("old", "yes");
  expect(current()?.status.status).toBe("needs_input");
  expect(fs.existsSync(path.join(dir, "site-choice"))).toBe(false);
});

function waitingForColor() {
  const meta = { id: "web_12345678abcd", by: "photon", started: Date.now() - 3000 };
  const dir = path.join(root(), meta.id);
  const question = randomUUID();
  const detail = "What favorite color should I enter?";
  save(root(), "current.json", meta);
  save(dir, "status.json", {
    status: "needs_input",
    question,
    detail,
    events: 1,
    at: Date.now() - 2000,
  });
  // Identical wording on both prompts makes the thread and timestamp decisive.
  update((db) =>
    db.messages.push(sent("prior-color", detail, -5000), sent("color", detail, -1000)),
  );
  return { dir, question };
}

it("does not use a signed 'Use teal' reply to an old question for a new field", async () => {
  const { dir, question } = waitingForColor();
  await reply("prior-color", "Use teal");
  expect(get(dir, "answer-" + question)).toBeUndefined();
  expect(fs.existsSync(path.join(dir, "answered-" + question))).toBe(false);
});

it("publishes only the color from a signed 'Use teal' reply to the current question", async () => {
  const { dir, question } = waitingForColor();
  await reply("color", "Use teal");
  expect(get(dir, "answer-" + question)).toBe("teal");
  expect(fs.existsSync(path.join(dir, "answered-" + question))).toBe(true);
});
