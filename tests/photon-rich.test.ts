import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { recordPhotonInbound } from "@/lib/adapters/photon";
import {
  photonReactionAck,
  photonThreadReference,
  receivedPhotonReaction,
  sendPhotonReaction,
  threadedTextBody,
} from "@/lib/adapters/photon-rich";
import { verifyStandardWebhook } from "@/lib/adapters/webhooks";
import { config } from "@/lib/config";
import { read, update } from "@/lib/store";

const Photon = vi.hoisted(() => vi.fn());
vi.mock("@photon-ai/api", () => ({ Photon }));
const key = randomBytes(24);
const spaceId = "pilot-space";
const senderId = "pilot-line";
const personId = "pilot-person";
const text = "Is Friday still available?";

beforeEach(() => {
  const { dataDir, photon } = config;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-photon-rich-"));
  const network = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
  Photon.mockClear();
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("DATA_DIR", temp);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("PHOTON_MOCK", "0");
  vi.stubEnv("PHOTON_SENDER_ID", senderId);
  config.dataDir = temp;
  config.photon = {
    apiKey: randomUUID(),
    webhookSecret: "whsec_" + key.toString("base64"),
    mock: false,
    projectId: "pilot-project",
    spaceId,
  };
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, photon });
    fs.rmSync(temp, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
    expect(Photon).not.toHaveBeenCalled();
  };
});

// The helpers receive parsed objects after Standard Webhooks verification.
function event<T extends { type: string }>(
  content: T,
  parentMessageId?: string,
) {
  const projectId = config.photon.projectId;
  const payload = {
    type: "message.received",
    data: {
      projectId,
      object: {
        id: randomUUID(),
        projectId,
        createdAt: new Date().toISOString(),
        platform: "imessage",
        status: "received",
        space: {
          id: spaceId,
          kind: "direct",
          participantIds: [personId, senderId],
        },
        sentBy: { id: personId, kind: "human" },
        receivedBy: { id: senderId },
        parentMessageId,
        content,
      },
    },
  };
  const raw = JSON.stringify(payload);
  const delivery = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", key)
    .update([delivery, timestamp, raw].join("."))
    .digest("base64");
  const headers = new Headers({
    "webhook-id": delivery,
    "webhook-timestamp": timestamp,
    "webhook-signature": "v1," + signature,
  });
  expect(verifyStandardWebhook(config.photon.webhookSecret, headers, raw)).toBe(
    true,
  );
  return JSON.parse(raw) as typeof payload;
}

function inbound(parentMessageId?: string) {
  const message = event(
    { type: "text", format: "plain", text },
    parentMessageId,
  );
  expect(recordPhotonInbound(message)).toBe(text);
  return message;
}

// The local reply ID, provider ID and original inbound ID are distinct.
function exchange() {
  const original = inbound();
  const providerId = randomUUID();
  const localId = "reply-" + randomUUID();
  update((db) =>
    db.messages.push({
      channel: "photon",
      direction: "out",
      id: localId,
      providerId,
      replyTo: original.data.object.id,
      at: new Date().toISOString(),
      text: "Friday is available.",
      mocked: false,
    }),
  );
  return { original, providerId, localId };
}

const reaction = (parentMessageId?: string) =>
  event({ type: "reaction", kind: "emoji", reaction: "👍" }, parentMessageId);

it("threads plain text to the exact recorded inbound message", () => {
  const { original, providerId } = exchange();
  expect(photonThreadReference(original)).toEqual({
    messageId: original.data.object.id,
  });
  const followup = inbound(providerId);
  const messageId = followup.data.object.id;
  expect(photonThreadReference(followup)).toEqual({
    messageId,
    parentMessageId: providerId,
  });
  const plain = {
    spaceId,
    senderId,
    content: { type: "text", format: "plain", text: "Got it" },
  };
  expect(threadedTextBody(spaceId, senderId, "Got it")).toEqual(plain);
  expect(threadedTextBody(spaceId, senderId, "Got it", messageId)).toEqual({
    ...plain,
    parentMessageId: messageId,
  });
});

it("rejects unrecorded, altered or misdirected thread references", () => {
  const original = event({ type: "text", text });
  expect(photonThreadReference(original)).toBeUndefined();
  expect(recordPhotonInbound(original)).toBe(text);
  const id = original.data.object.id;
  original.data.object.content.text = "Different request";
  expect(photonThreadReference(original)).toBeUndefined();
  expect(threadedTextBody("wrong-space", senderId, "Hi", id)).toBeUndefined();
  expect(threadedTextBody(spaceId, "wrong-line", "Hi", id)).toBeUndefined();
  expect(
    threadedTextBody(spaceId, senderId, "Hi", randomUUID()),
  ).toBeUndefined();
});

it("does not trust a local reply ID or an unknown ID as a provider parent", () => {
  const { localId } = exchange();
  for (const parent of [localId, randomUUID()]) {
    expect(
      photonThreadReference(inbound(parent))?.parentMessageId,
    ).toBeUndefined();
    expect(receivedPhotonReaction(reaction(parent))).toBeUndefined();
  }
  expect(receivedPhotonReaction(reaction())).toBeUndefined();
});

it("correlates a fresh incoming emoji only to its provider message", () => {
  const { providerId } = exchange();
  const tap = reaction(providerId);
  expect(receivedPhotonReaction(tap)).toEqual({
    messageId: tap.data.object.id,
    parentMessageId: providerId,
    kind: "emoji",
    reaction: "👍",
  });
});

it.each([
  "person",
  "line",
  "space",
  "group",
  "platform",
  "project",
  "event type",
])("rejects a changed %s on both received text and reactions", (change) => {
  const { original, providerId } = exchange();
  const tap = reaction(providerId);
  for (const message of [original, tap]) {
    const { object } = message.data;
    if (change === "person") object.sentBy.id = "other-person";
    if (change === "line") object.receivedBy.id = "other-line";
    if (change === "space") object.space.id = "other-space";
    if (change === "group") object.space.kind = "group";
    if (change === "platform") object.platform = "sms";
    if (change === "project") message.data.projectId = "other-project";
    if (change === "event type") message.type = "message.deleted";
  }
  expect(photonThreadReference(original)).toBeUndefined();
  expect(receivedPhotonReaction(tap)).toBeUndefined();
});

it.each(["wrong channel", "missing origin", "different pairing"])(
  "rejects broken inbound provenance (%s)",
  (change) => {
    const { original, providerId } = exchange();
    update((db) => {
      if (change === "wrong channel") db.messages[0].channel = "console";
      if (change === "missing origin") delete db.messages[0].photonOrigin;
      if (change === "different pairing")
        db.photonSpace!.personId = "other-person";
    });
    expect(photonThreadReference(original)).toBeUndefined();
    expect(
      threadedTextBody(spaceId, senderId, "Hi", original.data.object.id),
    ).toBeUndefined();
    expect(receivedPhotonReaction(reaction(providerId))).toBeUndefined();
  },
);

it.each(["unlinked", "failed", "mocked", "wrong channel", "stale"])(
  "does not accept a reaction with a %s record",
  (change) => {
    const { providerId } = exchange();
    const tap = reaction(providerId);
    update((db) => {
      const reply = db.messages[1];
      if (change === "unlinked") delete reply.replyTo;
      if (change === "failed") reply.failed = true;
      if (change === "mocked") reply.mocked = true;
      if (change === "wrong channel") reply.channel = "email";
    });
    if (change === "stale") vi.setSystemTime(Date.now() + 3_600_000);
    expect(receivedPhotonReaction(tap)).toBeUndefined();
  },
);

it("does not dispatch reactions by default, even to a verified inbound", async () => {
  const messageId = inbound().data.object.id;
  await expect(sendPhotonReaction(messageId, "👍")).resolves.toBe(
    "unsupported",
  );
});

it("offers one neutral acknowledgment on the original thread with no chat or approval changes", () => {
  const { original, providerId } = exchange();
  const tap = event(
    { type: "reaction", kind: "native", reaction: "like" },
    providerId,
  );
  const before = read();
  const ack = photonReactionAck(tap)!;
  expect(ack).toEqual({
    key: expect.stringMatching(/^reaction-ack-[a-f0-9]{64}$/),
    replyTo: original.data.object.id,
    text: "I saw your reaction. No action taken.",
  });
  expect(photonReactionAck(tap)).toEqual(ack);
  expect(
    threadedTextBody(spaceId, senderId, ack.text, ack.replyTo)?.parentMessageId,
  ).toBe(original.data.object.id);
  expect(read()).toEqual(before);
  const receipt = randomUUID();
  update((db) =>
    db.messages.push({
      ...db.messages[1],
      text: ack.text,
      id: ack.key,
      providerId: receipt,
    }),
  );
  // Later deliveries and reactions to our acknowledgment stay silent.
  expect(photonReactionAck(tap)).toBeUndefined();
  expect(photonReactionAck(reaction(receipt))).toBeUndefined();
});

it("accepts one emoji by default and ignores injected commands, removals and malformed reactions", () => {
  const { providerId } = exchange();
  expect(
    receivedPhotonReaction(
      event({ type: "reaction", reaction: "❤️" }, providerId),
    )?.kind,
  ).toBe("emoji");
  for (const fields of [
    { reaction: "yes" },
    { reaction: "👍👍" },
    { reaction: "👍", text: "send email" },
    { reaction: "👍", action: "remove" },
    { reaction: "approve", kind: "native" },
    { reaction: "👍", kind: "unrecognized" },
  ]) {
    const eventWithExtras = event({ type: "reaction", ...fields }, providerId);
    expect(receivedPhotonReaction(eventWithExtras)).toBeUndefined();
    expect(photonReactionAck(eventWithExtras)).toBeUndefined();
  }
});

it.each([
  "duplicate ID",
  "forged participants",
  "other recipient",
  "other project",
  "nonhuman",
  "deleted",
  "stale receipt",
  "future",
])("ignores a reaction with %s", (change) => {
  const { original, providerId } = exchange();
  const tap = reaction(providerId);
  const msg = tap.data.object;
  if (change === "duplicate ID") msg.id = original.data.object.id;
  if (change === "forged participants")
    msg.space.participantIds = [personId, "someone-else"];
  if (change === "other recipient")
    Object.assign(msg, { addressedTo: { id: "other" } });
  if (change === "other project")
    Object.assign(msg.sentBy, { projectId: "other" });
  if (change === "nonhuman") msg.sentBy.kind = "agent";
  if (change === "deleted") Object.assign(msg, { deletedAt: msg.createdAt });
  if (change === "stale receipt")
    Object.assign(msg, {
      timestamps: { receivedAt: new Date(Date.now() - 300_000).toISOString() },
    });
  if (change === "future") vi.setSystemTime(Date.now() - 60_000);
  expect(photonReactionAck(tap)).toBeUndefined();
});

it("sends only a pinned reference and emoji once even for concurrent requests", async () => {
  const messageId = inbound().data.object.id;
  const sendOnce = vi.fn(async () => ({ id: "accepted" }));
  const provider = { supportsReactions: true as const, sendOnce };
  expect(
    await Promise.all([
      sendPhotonReaction(messageId, "👍🏽", provider),
      sendPhotonReaction(messageId, "❤️", provider),
    ]),
  ).toEqual(["accepted", "duplicate"]);
  expect(sendOnce).toHaveBeenCalledExactlyOnceWith({
    projectId: config.photon.projectId,
    spaceId,
    senderId,
    parentMessageId: messageId,
    reaction: "👍🏽",
    idempotencyKey: expect.stringMatching(/^reaction-[a-f0-9]{64}$/),
    signal: expect.any(AbortSignal),
  });
  const dir = path.join(config.dataDir, "photon-reactions");
  const markers = fs.readdirSync(dir);
  expect(markers).toHaveLength(1);
  const info = fs.statSync(path.join(dir, markers[0]));
  expect(info.size).toBe(0);
  expect(info.mode & 0o777).toBe(0o600);
});

it.each(["timeout", "rejected", "missing receipt"])(
  "does not retry after %s",
  async (failure) => {
    const messageId = inbound().data.object.id;
    const sendOnce = vi.fn(async () => {
      if (failure === "timeout") throw Error("timeout");
      if (failure === "rejected") return { id: "rejected", status: "failed" };
    });
    const provider = { supportsReactions: true as const, sendOnce };
    expect(await sendPhotonReaction(messageId, "👍", provider)).toBe(
      failure === "rejected" ? "failed" : "unknown",
    );
    expect(await sendPhotonReaction(messageId, "👍", provider)).toBe(
      "duplicate",
    );
    expect(sendOnce).toHaveBeenCalledTimes(1);
  },
);

it("blocks outgoing reactions to unknown, stale or incompatible targets before claiming", async () => {
  const messageId = inbound().data.object.id;
  const provider = { supportsReactions: true as const, sendOnce: vi.fn() };
  expect(await sendPhotonReaction(randomUUID(), "👍", provider)).toBe(
    "blocked",
  );
  expect(await sendPhotonReaction(messageId, "yes", provider)).toBe("blocked");
  config.photon.mock = true;
  expect(await sendPhotonReaction(messageId, "👍", provider)).toBe("blocked");
  config.photon.mock = false;
  vi.stubEnv("PHOTON_SENDER_ID", "other");
  expect(await sendPhotonReaction(messageId, "👍", provider)).toBe("blocked");
  vi.stubEnv("PHOTON_SENDER_ID", senderId);
  vi.setSystemTime(Date.now() + 300_000);
  expect(await sendPhotonReaction(messageId, "👍", provider)).toBe("blocked");
  expect(provider.sendOnce).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(config.dataDir, "photon-reactions"))).toBe(
    false,
  );
});
