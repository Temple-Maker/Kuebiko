import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { config } from "@/lib/config";
import { read, update } from "@/lib/store";
import { recordPhotonInbound, sendPhoton } from "@/lib/adapters/photon";

// Exercise the actual SDK and signed route. Only the reply is stubbed.
vi.mock(import("@/lib/adapters/photon"), async (real) => ({
  ...(await real()),
  sendPhoton: vi.fn(async () => {}),
}));

const secret = randomBytes(24);
const pin = { spaceId: "conversation", senderId: "agent", personId: "parent" };
const network = vi.fn<typeof fetch>();
let messageId: string;
let steps: string[];
beforeEach(() => {
  const { dataDir, photon } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "florence-seen-"));
  config.dataDir = dir;
  config.photon = {
    apiKey: "fixture",
    projectId: "sample",
    mock: false,
    spaceId: pin.spaceId,
    webhookSecret: "whsec_" + secret.toString("base64"),
  };
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("KUEBIKO_READ_RECEIPTS", undefined);
  vi.stubEnv("FAMILY_OFFLINE", "0");
  update((db) => {
    db.photonSpace = pin;
  });
  messageId = randomUUID();
  steps = [];
  vi.stubGlobal("fetch", network);
  network.mockReset().mockImplementation(async () => {
    steps.push("read");
    return new Response(null, { status: 202 });
  });
  vi.mocked(sendPhoton)
    .mockReset()
    .mockImplementation(async () => {
      steps.push("reply");
    });
  return () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, photon });
    fs.rmSync(dir, { recursive: true, force: true });
  };
});

function push(
  content: unknown = { type: "text", text: "help" },
  valid = true,
  patch = {},
) {
  const object = {
    id: messageId,
    content,
    createdAt: new Date(Date.now() - 500).toISOString(),
    platform: "imessage",
    sentBy: { id: pin.personId, kind: "human" },
    receivedBy: { id: pin.senderId, kind: "agent" },
    space: {
      id: pin.spaceId,
      kind: "direct",
      participantIds: [pin.personId, pin.senderId],
    },
    ...patch,
  };
  const body = JSON.stringify({
    type: "message.received",
    data: { projectId: "sample", object },
  });
  const id = randomUUID(),
    stamp = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", secret)
    .update([id, stamp, body].join("."))
    .digest("base64");
  return POST(
    new Request("https://app.example.org/api/photon/webhook", {
      method: "POST",
      body,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": stamp,
        "webhook-signature": "v1," + (valid ? sig : "bad"),
      },
    }),
  );
}

it.each(["0", "1"])(
  "marks a message once before replying with rich mode %s",
  async (rich) => {
    vi.stubEnv("KUEBIKO_RICH_MESSAGES", rich);
    expect((await push()).status).toBe(200);
    expect((await push()).status).toBe(200);
    expect(steps).toEqual(["read", "reply"]);
    const req = network.mock.calls[0][0] as Request;
    expect(req.method).toBe("POST");
    expect(req.url).toBe(
      "https://api.photon.codes/v1/projects/sample/spaces/conversation/read?actorId=agent",
    );
    expect(req.body).toBeNull();
  },
);
it("starts the read receipt before private attachment processing", async () => {
  await push({ type: "voice", attachmentId: "sample-file" });
  expect((network.mock.calls[0][0] as Request).url).toContain(
    "/conversation/read?",
  );
  expect(read().messages[0].privateKind).toBe("media");
  expect(sendPhoton).toHaveBeenCalledTimes(1);
});
it.each(["original", "delivered"])("keeps a signed reply to %s private after the evidence has expired", async parentMessageId => {
  vi.stubEnv("KUEBIKO_MEDIA", "1");
  const at = new Date(Date.now() - 660_000).toISOString();
  update(db => db.messages.push({
    id: "original", at, channel: "photon", direction: "in", privateKind: "media",
    text: "[Private attachment]", photonOrigin: { ...pin, projectId: "sample", sentAt: at },
  }, {
    id: "outgoing", at, channel: "photon", direction: "out", privateKind: "media",
    providerId: "delivered", mocked: false, replyTo: "original", text: "[Private attachment reply]",
  }));
  const content = { type: "text", text: "Add task: private detail from the form" };
  expect((await push(content, true, { parentMessageId })).status).toBe(200);
  expect((await push(content, true, { parentMessageId })).status).toBe(200);
  expect(network).not.toHaveBeenCalled();
  expect(sendPhoton).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/no longer/), expect.any(String),
    { replyTo: messageId, privateKind: "media" },
  );
  expect(recordPhotonInbound({
    type: "message.received",
    data: {
      projectId: "sample", object: {
        id: "second", platform: "imessage", content, parentMessageId,
        sentBy: { id: pin.personId, kind: "human" }, receivedBy: { id: pin.senderId },
        space: { id: pin.spaceId, kind: "direct" },
      },
    },
  })).toBeUndefined();
  expect(read().messages).toHaveLength(3);
  expect(JSON.stringify(read())).not.toContain("private detail");
});
it("keeps a shared location out of the read receipt and history", async () => {
  await push({ type: "text", text: "My location: 37.7793, -122.4193" });
  expect(steps).toEqual(["read", "reply"]);
  expect(read().messages[0].privateKind).toBe("location");
  expect((network.mock.calls[0][0] as Request).body).toBeNull();
});
it("keeps answering when the receipt fails", async () => {
  network.mockRejectedValueOnce(Error("network unavailable"));
  expect((await push()).status).toBe(200);
  expect(network).toHaveBeenCalledTimes(1);
  expect(sendPhoton).toHaveBeenCalledTimes(1);
});
it("ignores forged input, unrelated senders, groups, reactions and unverified metadata", async () => {
  expect((await push(undefined, false)).status).toBe(401);
  await push(undefined, true, { sentBy: { id: "other", kind: "human" } });
  await push(undefined, true, { space: { id: pin.spaceId, kind: "group" } });
  await push({ type: "reaction", kind: "native", reaction: "like" });
  await push(undefined, true, { addressedTo: { id: "other" } });
  expect(network).not.toHaveBeenCalled();
});
