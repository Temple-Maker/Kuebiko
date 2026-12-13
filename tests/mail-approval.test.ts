import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { config } from "@/lib/config";
import {
  handleMailLike,
  handleMailReply,
  handleMailText,
  pendingMailParent,
} from "@/lib/mailbox";
import * as booking from "@/lib/mailbox/booking";
import { changeMailbox, mailbox } from "@/lib/mailbox/state";
import { proactiveCandidates } from "@/lib/personal/followups";
import { read, update, type Message, type Run } from "@/lib/store";

vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = {
      sendMessage: async () => ({ id: randomUUID(), status: "dispatched" }),
    };
  },
}));

const secret = randomBytes(32);
const pin = { personId: "human", senderId: "assistant", spaceId: "direct" };
const projectId = "project";
const address = "pilot@synthetic.primitive.email";
const text = "Please confirm the time.";
const request = "Draft an email saying " + text;
const network = vi.fn<typeof fetch>();
const at = (ms = 0) => new Date(Date.now() + ms).toISOString();
const digest = (s: string) => createHash("sha256").update(s).digest("hex");

beforeEach(() => {
  const { dataDir, primitive, photon } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mail-approval-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T20:00:00Z"));
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("OPENAI_API_KEY", "");
  vi.stubEnv("FAMILY_OFFLINE", "1");
  config.dataDir = dir;
  config.photon = {
    mock: false,
    projectId,
    apiKey: "offline",
    webhookSecret: "whsec_" + secret.toString("base64"),
    spaceId: pin.spaceId,
  };
  config.primitive = {
    mock: false,
    apiKey: "offline",
    webhookSecret: "offline",
    from: address,
    notifyTo: "",
  };
  vi.stubGlobal(
    "fetch",
    network.mockReset().mockImplementation(async () =>
      Response.json({
        success: true,
        data: { id: randomUUID(), delivery_status: "delivered" },
      }),
    ),
  );
  update((db) => {
    db.photonSpace = pin;
  });
  return () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    Object.assign(config, { dataDir, photon, primitive });
    fs.rmSync(dir, { recursive: true, force: true });
  };
});

// Exercise the signed webhook including native reaction routing. All outbound
// traffic is intercepted by the fake SDK and fetch above.
async function phone(text?: string, parentMessageId?: string, id = randomUUID()) {
  const body = JSON.stringify({
    type: "message.received",
    data: {
      projectId,
      object: {
        id,
        parentMessageId,
        platform: "imessage",
        createdAt: at(),
        space: { id: pin.spaceId, kind: "direct" },
        receivedBy: { id: pin.senderId, kind: "agent" },
        sentBy: { id: pin.personId, kind: "human" },
        content:
          text === undefined
            ? { type: "reaction", kind: "native", reaction: "like" }
            : { type: "text", format: "plain", text },
      },
    },
  });
  const delivery = randomUUID();
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", secret)
    .update([delivery, ts, body].join("."))
    .digest("base64");
  const response = await POST(
    new Request("https://app.example/api/photon/webhook", {
      method: "POST",
      body,
      headers: {
        "webhook-id": delivery,
        "webhook-timestamp": ts,
        "webhook-signature": "v1," + sig,
      },
    }),
  );
  expect(response.status).toBe(200);
  return id;
}

async function preview(command = request) {
  const id = await phone(command);
  const db = read();
  const prompt = db.messages.at(-1)!;
  expect(prompt.replyTo).toBe(id);
  expect(prompt.text).toContain("Primitive · To " + address);
  expect(prompt.text).toContain("“" + mailbox().draft!.body + "”");
  expect(prompt.text).toMatch(/\?$/);
  expect(prompt.text).not.toMatch(/reply exactly|send email|cancel email/i);
  expect(pendingMailParent(db)).toBe(prompt);
  expect(read()).toEqual(db);
  expect(network).not.toHaveBeenCalled();
  vi.setSystemTime(Date.now() + 1000);
  return prompt.providerId!;
}

function inbound(text: string, parentMessageId?: string, patch: Partial<Message> = {}) {
  const photonId = randomUUID(),
    sentAt = at();
  update((db) =>
    db.messages.push({
      id: photonId,
      text,
      direction: "in",
      channel: "photon",
      at: sentAt,
      photonOrigin: { ...pin, projectId, sentAt },
      ...patch,
    }),
  );
  return { by: "photon", photonId, sentAt, parentMessageId };
}

it.each([
  "Yes",
  "Yes, please!",
  "Yes, please send it",
  "sounds good",
  "go ahead and send it",
  "send it",
  "send email",
])(
  "accepts a fresh signed %s once for the shown content and fixed destination",
  async (answer) => {
    const parent = await preview();
    const id = await phone(answer, answer === "Yes" ? undefined : parent);
    await phone(answer, parent, id);
    expect(network).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(network.mock.calls[0][1]?.body))).toMatchObject({
      from: address,
      to: address,
      body_text: text,
    });
    expect(mailbox().last).toMatchObject({
      status: "delivered",
      approvalDigest: digest(id),
    });
    expect(mailbox().draft).toBeUndefined();
    expect(pendingMailParent(read())).toBeUndefined();
  },
);

it.each([
  "no",
  "No thanks!",
  "don't send it",
  "please don’t",
  "never mind",
  "cancel email",
])("discards only the current proposal on %s", async (answer) => {
  const parent = await preview();
  await phone(answer, parent);
  await phone(undefined, parent);
  expect(mailbox().draft).toBeUndefined();
  expect(mailbox().last).toBeUndefined();
  expect(network).not.toHaveBeenCalled();
});

it("requires a verified native like on the exact question and rejects duplicate reactions", async () => {
  const parent = await preview();
  await phone(undefined, "old");
  expect(network).not.toHaveBeenCalled();
  const id = await phone(undefined, parent);
  await phone(undefined, parent);
  expect(read().messages.find((m) => m.id === id)).toMatchObject({
    reactionTo: parent,
    reactionSource: "webhook",
  });
  expect(mailbox().last?.approvalDigest).toBe(digest(id));
  expect(network).toHaveBeenCalledTimes(1);
});

it("consumes a recorded poll like before any await and never retries an unconfirmed send", async () => {
  const parent = await preview();
  const ctx = inbound("👍", parent, {
    privateKind: "reaction",
    reactionTo: parent,
    reactionSource: "poll",
  });
  network.mockRejectedValueOnce(new Error("timeout"));
  await Promise.all([handleMailLike(parent, ctx), handleMailLike(parent, ctx)]);
  expect(network).toHaveBeenCalledTimes(1);
  expect(mailbox().last).toMatchObject({
    status: "unknown",
    approvalDigest: digest(ctx.photonId),
  });
  const reminders = proactiveCandidates();
  expect(reminders).toHaveLength(1);
  changeMailbox((box) => {
    box.last!.approvalDigest = digest("other");
  });
  expect(proactiveCandidates()).toEqual([]);
});

it.each([
  "👍",
  "yes, but wait",
  "Don't send it yet",
  "yes?",
  "send it to someone else",
  "she said yes",
])("never treats ambiguous text or a typed emoji (%s) as approval", async (answer) => {
  const parent = await preview();
  const ctx = inbound(answer, parent);
  await handleMailReply(answer, ctx);
  await handleMailLike(parent, ctx);
  expect(mailbox().draft).toBeDefined();
  expect(network).not.toHaveBeenCalled();
});

it.each(["yes", "send email", "no"])(
  "rejects %s aimed at another proposal",
  async (answer) => {
    await preview();
    const ctx = inbound(answer, "other");
    expect(await handleMailText(answer, ctx)).toContain("Nothing sent");
    expect(mailbox().draft).toBeDefined();
    expect(network).not.toHaveBeenCalled();
  },
);

it("leaves replies to a different active question for its own handler", async () => {
  await preview();
  update((db) =>
    db.messages.push({
      id: "other",
      direction: "out",
      channel: "photon",
      at: at(),
      providerId: "another",
      text: "Another question?",
      mocked: false,
    }),
  );
  expect(await handleMailReply("yes", inbound("yes", "another"))).toBeUndefined();
  expect(network).not.toHaveBeenCalled();
});

it.each([
  "failed preview",
  "changed preview",
  "duplicate parent",
  "changed draft",
  "changed request",
  "changed destination",
  "changed pairing",
  "expired",
  "pending choice",
  "wrong identity",
  "future answer",
  "out-of-order answer",
  "substituted answer",
  "unverified like",
  "mocked preview",
])("does not dispatch after %s", async (change) => {
  const parent = await preview();
  update((db) => {
    const prompt = db.messages.at(-1)!;
    if (change === "failed preview") prompt.failed = true;
    if (change === "mocked preview") prompt.mocked = true;
    if (change === "changed request") db.messages.at(-2)!.text += " More.";
    if (change === "changed preview") prompt.text += " More.";
    if (change === "duplicate parent") db.messages.unshift({ ...prompt, id: "second" });
    if (change === "changed pairing") db.photonSpace!.personId = "someone-else";
    if (change === "pending choice")
      db.careDialog = { id: "next", stage: "slot", at: at() };
  });
  if (change === "changed draft")
    changeMailbox((box) => {
      box.draft!.body = "Different";
    });
  if (change === "changed destination")
    config.primitive.from = "other@synthetic.primitive.email";
  if (change === "expired") vi.setSystemTime(Date.now() + 299000);
  if (change === "unverified like") {
    const ctx = inbound("👍", parent, { privateKind: "reaction", reactionTo: parent });
    await handleMailLike(parent, ctx);
  } else {
    const ctx = inbound(change === "substituted answer" ? "no" : "yes", parent);
    update((db) => {
      const origin = db.messages.at(-1)!.photonOrigin!;
      if (change === "wrong identity") origin.senderId = "other";
      if (change === "future answer") ctx.sentAt = origin.sentAt = at(1000);
      if (change === "out-of-order answer") ctx.sentAt = origin.sentAt = at(-2000);
    });
    await handleMailReply("yes", ctx);
  }
  expect(network).not.toHaveBeenCalled();
  expect(mailbox().last).toBeUndefined();
});

it.each([true, false])(
  "rechecks the confirmation source on a signed reply (changed %s)",
  async (changed) => {
    const receipt = {
      run: { id: "run" } as Run,
      body: "Synthetic appointment confirmed. Reference APT-1234567890.",
    };
    const latest = vi.spyOn(booking, "latestBooking").mockReturnValue(receipt);
    const parent = await preview("Email my booking confirmation");
    if (changed) latest.mockReturnValue(undefined);
    await phone("sure", parent);
    expect(network).toHaveBeenCalledTimes(changed ? 0 : 1);
    if (!changed) expect(mailbox().last?.sourceRunId).toBe("run");
  },
);
