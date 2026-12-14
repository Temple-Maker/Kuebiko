import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { think } from "@/lib/autonomy/model";
import { config } from "@/lib/config";
import { researchForAgent } from "@/lib/personal/research";
import { update } from "@/lib/store";

// Exercise the real webhook, history, planner loop and outbound formatting.
// Capture the actual Photon payload, independently of the local transcript.
vi.mock(import("@/lib/autonomy/model"), async (original) => ({
  ...(await original()),
  think: vi.fn(),
  metric: vi.fn(),
}));
vi.mock(import("@/lib/personal/research"), async (original) => ({
  ...(await original()),
  researchForAgent: vi.fn(),
}));
const delivered: { id: string; text: string }[] = [];
vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = {
      async sendMessage({ body }: { body: { content: { text: string } } }) {
        const id = randomUUID();
        delivered.push({ id, text: body.content.text });
        return { id, status: "dispatched" };
      },
    };
  },
}));

const secret = randomBytes(32);
const pin = { personId: "human", senderId: "agent", spaceId: "direct" };
const projectId = "project";
const question = "Where should we have dinner in Portland? Give me two options.";
const answer = "Try Birch Lantern for handmade pasta or Copper Fern for a quiet patio.";
const sources = [
  "https://birch.example.org/restaurants/portland/river-district/birch-lantern/seasonal-dinner-menu-and-hours",
  "https://copper.example.org/locations/portland/old-town/copper-fern/outdoor-dining-and-evening-menu",
];
const followup = "Can you send me the links?";

beforeEach(() => {
  const { dataDir, photon, appUrl } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "research-reply-"));
  config.dataDir = dir;
  config.appUrl = "https://app.example.org";
  config.photon = {
    projectId,
    spaceId: pin.spaceId,
    mock: false,
    apiKey: "offline",
    webhookSecret: "whsec_" + secret.toString("base64"),
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T21:00:00Z"));
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("OPENAI_API_KEY", "offline");
  vi.stubEnv("FAMILY_OFFLINE", "1");
  const network = vi.fn().mockRejectedValue(Error("Offline"));
  vi.stubGlobal("fetch", network);
  delivered.length = 0;
  update((db) => {
    db.photonSpace = pin;
  });
  return () => {
    vi.resetAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, photon, appUrl });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

async function message(text: string, parentMessageId?: string) {
  vi.setSystemTime(Date.now() + 1_000);
  const messageId = randomUUID();
  const raw = JSON.stringify({
    type: "message.received",
    data: {
      projectId,
      object: {
        id: messageId,
        projectId,
        parentMessageId,
        createdAt: new Date().toISOString(),
        platform: "imessage",
        status: "received",
        sentBy: { id: pin.personId, kind: "human" },
        receivedBy: { id: pin.senderId, kind: "agent" },
        space: {
          id: pin.spaceId,
          kind: "direct",
          participantIds: [pin.personId, pin.senderId],
        },
        content: { type: "text", format: "plain", text },
      },
    },
  });
  // Redelivery gets a new webhook ID but retains the same incoming message.
  async function deliver() {
    const id = randomUUID();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret)
      .update([id, timestamp, raw].join("."))
      .digest("base64");
    const start = delivered.length;
    const response = await POST(
      new Request("https://app.example.org/api/photon/webhook", {
        method: "POST",
        body: raw,
        headers: {
          "webhook-id": id,
          "webhook-timestamp": timestamp,
          "webhook-signature": "v1," + signature,
        },
      }),
    );
    expect(response.status).toBe(200);
    return delivered.slice(start);
  }
  return { messageId, replies: await deliver(), redeliver: deliver };
}

function plan(prose = answer, urls = sources) {
  const usage = { input_tokens: 12, output_tokens: 6 };
  const args = { mode: "verify", query: "Portland restaurants dinner menus" };
  const draft = prose + "\n\nIf you want, I can narrow these down by price.";
  vi.mocked(think)
    .mockResolvedValueOnce({
      text: "",
      usage,
      args,
      call: {
        type: "function_call",
        name: "research",
        call_id: randomUUID(),
        arguments: JSON.stringify(args),
      },
    })
    .mockResolvedValueOnce({ text: draft, usage, args: {}, call: undefined });
  vi.mocked(researchForAgent).mockResolvedValueOnce({
    status: "verified",
    text: [
      "Web research · " + prose,
      ...urls.map((url) => url + "?utm_source=openai"),
    ].join("\n"),
  });
}

async function requestLinks(parent?: string) {
  const decisions = vi.mocked(think).mock.calls.length;
  const searches = vi.mocked(researchForAgent).mock.calls.length;
  const result = await message(followup, parent);
  expect(result.replies.map((m) => m.text)).toEqual([sources.join("\n")]);
  expect(think).toHaveBeenCalledTimes(decisions);
  expect(researchForAgent).toHaveBeenCalledTimes(searches);
  return result;
}

it.each(["1", "0"])(
  "sends one natural answer and handles a plain request for sources once (rich messages %s)",
  async (rich) => {
    vi.stubEnv("KUEBIKO_RICH_MESSAGES", rich);
    plan();
    const first = await message(question);
    expect(first.replies.map((m) => m.text)).toEqual([answer]);
    expect(await first.redeliver()).toEqual([]);
    expect(researchForAgent).toHaveBeenCalledTimes(1);
    const links = await requestLinks();
    expect(await links.redeliver()).toEqual([]);
    expect(think).toHaveBeenCalledTimes(2);
    expect(researchForAgent).toHaveBeenCalledTimes(1);
  },
);

it("includes both clean links in one answer when requested up front", async () => {
  plan();
  const { replies } = await message(question + " Please include links.");
  expect(replies.map((m) => m.text)).toEqual([answer + "\n\n" + sources.join("\n")]);
  expect(researchForAgent).toHaveBeenCalledTimes(1);
});

it.each(["answer", "question"])(
  "uses the earlier %s as the explicit parent even after another recommendation",
  async (parent) => {
    plan();
    const first = await message(question);
    plan("Spruce Table serves brunch.", ["https://spruce.example.org/menu/brunch"]);
    const second = await message("How about brunch in Portland?");
    expect(second.replies[0].text).toContain("Spruce Table");
    expect(researchForAgent).toHaveBeenCalledTimes(2);
    await requestLinks(parent === "answer" ? first.replies[0].id : first.messageId);
  },
);

it.each(["unrelated", "unknown"])(
  "does not substitute the latest sources for an %s parent",
  async (kind) => {
    const other = await message("Help");
    plan();
    await message(question);
    expect(researchForAgent).toHaveBeenCalledTimes(1);
    const parent = kind === "unrelated" ? other.replies[0].id : randomUUID();
    const { replies } = await message(followup, parent);
    expect(replies).toHaveLength(1);
    expect(replies.map((m) => m.text).join("\n")).not.toMatch(/https?:|example\.org/i);
    expect(think).toHaveBeenCalledTimes(2);
    expect(researchForAgent).toHaveBeenCalledTimes(1);
  },
);

it("keeps all six references over three searches and returns them only on request", async () => {
  const urls = Array.from({ length: 6 }, (_, i) => "https://library.example.org/branch-" + (i + 1));
  const usage = { input_tokens: 12, output_tokens: 6 };
  for (let i = 0; i < 3; i++) {
    const args = { mode: "verify", query: ["Library hours", "Library events", "Library fees"][i] };
    vi.mocked(think).mockResolvedValueOnce({
      text: "", usage, args,
      call: { type: "function_call", name: "research", call_id: randomUUID(), arguments: JSON.stringify(args) },
    });
    vi.mocked(researchForAgent).mockResolvedValueOnce({
      status: "verified",
      text: ["Web research · Open until six with free events.",
        ...urls.slice(2 * i, 2 * i + 2).map(url => url + "?utm_source=openai")].join("\n"),
    });
  }
  const summary = "The library is open until six. Its events are free.";
  vi.mocked(think).mockResolvedValueOnce({ text: summary, usage, args: {}, call: undefined });
  const result = await message("Check library hours, events and fees.");
  expect(result.replies.map(r => r.text)).toEqual([summary]);
  const follow = await message(followup, result.replies[0].id);
  expect(follow.replies.map(r => r.text)).toEqual([urls.join("\n")]);
  expect(researchForAgent).toHaveBeenCalledTimes(3);
  expect(think).toHaveBeenCalledTimes(4);
});
