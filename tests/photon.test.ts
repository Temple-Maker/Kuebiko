import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { clinic, pay } from "@/lib/accounts";
import type { PhotonEvent } from "@/lib/adapters/photon";
import { config } from "@/lib/config";
import mail from "@/lib/family/mail.json";
import { ingest } from "@/lib/family/record";
import { now, read, update } from "@/lib/store";

const key = crypto.randomBytes(24);
const code = "synthetic-pair-code";
const pair = "pair " + code;
const binding = { spaceId: "home", senderId: "florence", personId: "parent" };

beforeEach(() => {
  const { dataDir, photon } = config;
  const temp = fs.mkdtempSync(os.tmpdir() + "/kuebiko-msg-");
  config.dataDir = temp;
  config.photon = {
    apiKey: "",
    projectId: "demo",
    spaceId: "",
    webhookSecret: "whsec_" + key.toString("base64"),
    mock: true,
  };
  vi.stubEnv("PHOTON_PAIR_CODE", code);
  vi.stubEnv("PHOTON_SENDER_ID", binding.senderId);
  vi.stubEnv("FAMILY_OFFLINE", "1");
  return () => {
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, photon });
    fs.rmSync(temp, { recursive: true, force: true });
  };
});

async function post(
  id: string,
  text: string,
  options: {
    space?: string;
    person?: string;
    sender?: string;
    kind?: string;
    spaceKind?: string;
    createdAt?: string;
    delivery?: string;
    unsigned?: boolean;
  } = {},
) {
  const body = JSON.stringify({
    type: "message.received",
    data: {
      projectId: "demo",
      object: {
        id,
        createdAt: options.createdAt ?? now(),
        platform: "imessage",
        space: {
          id: options.space ?? binding.spaceId,
          kind: options.spaceKind ?? "direct",
        },
        receivedBy: { id: options.sender ?? binding.senderId },
        sentBy: {
          kind: options.kind ?? "human",
          id: options.person ?? binding.personId,
        },
        content: { type: "text", text },
      },
    },
  } satisfies PhotonEvent);
  const delivery = options.delivery ?? "delivery-" + id;
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto
    .createHmac("sha256", key)
    .update(`${delivery}.${ts}.${body}`)
    .digest("base64");
  const response = await POST(
    new Request("http://localhost/api/photon/webhook", {
      method: "POST",
      body,
      headers: options.unsigned
        ? {}
        : {
            "webhook-id": delivery,
            "webhook-timestamp": ts,
            "webhook-signature": "v1," + sig,
          },
    }),
  );
  expect(response.status).toBe(options.unsigned ? 401 : 200);
}

it("requires a signed human message in a preconfigured direct space", async () => {
  config.photon.spaceId = binding.spaceId;
  await post("unsigned", "status", { unsigned: true });
  await post("other", "status", { space: "elsewhere" });
  await post("bot", "status", { kind: "bot" });
  expect(read().messages).toEqual([]);
  await post("status", "status");
  expect(read().messages.map((m) => m.direction)).toEqual(["in", "out"]);
});

it("pairs only with the private code in a direct message and keeps it out of the log", async () => {
  await post("unpaired", "status");
  await post("wrong", "pair something-else");
  await post("group", pair, { spaceKind: "group" });
  await post("wrong-line", pair, { sender: "other-line" });
  await post("unsigned", pair, { unsigned: true });
  expect(read().photonSpace).toBeUndefined();
  expect(read().messages).toEqual([]);

  await post("pair", pair);
  const db = read();
  expect(db.photonSpace).toEqual(binding);
  expect(db.messages).toMatchObject([
    { direction: "in", text: "Test phone paired" },
    { direction: "out", channel: "photon", mocked: true },
  ]);
  expect(JSON.stringify(db)).not.toContain(code);
});

it("ignores a second pairing text even when the phone sends a new message ID", async () => {
  await post("first", pair);
  const paired = read();
  expect(paired.photonSpace).toEqual(binding);
  await post("second", pair);
  await post("another-code", "Pair different-code");
  expect(read()).toEqual(paired);
});

it("ignores redeliveries and keeps the paired space and person pinned", async () => {
  const createdAt = now();
  await post("pair", pair, { createdAt });
  await post("question", "status", { createdAt });
  const before = read();
  expect(before.messages).toHaveLength(4);
  await post("pair", pair, { createdAt, delivery: "retry" });
  await post("question", "status", { createdAt });
  await post("question", "status", { createdAt, delivery: "retry-question" });
  await post("new-space", pair, { space: "elsewhere" });
  await post("other-space", "status", { space: "elsewhere" });
  await post("other-person", "status", { person: "stranger" });
  expect(read()).toEqual(before);
});

it("cites the updated appointment and school meeting in the schedule reply", async () => {
  for (const message of mail) await ingest(message, "me", false);
  await post("pair", pair);
  await post("schedule", "What’s coming up for Maya?");
  const db = read();
  const reply = db.messages.at(-1)!;
  expect(reply).toMatchObject({
    channel: "photon",
    direction: "out",
    mocked: true,
    id: "reply-delivery-schedule",
  });
  expect(reply.text).toMatch(/Dec 16 at 4:30 PM.*Bright Steps, Dec 10/);
  expect(reply.text).toMatch(/Dec 17 at 10:00 AM.*school, Dec 7/);
  expect(reply.text).not.toContain("Dec 15");
  expect(db.runs).toEqual([]);
  expect(db.approvals).toEqual([]);
});

it("ignores a yes sent before the request even when its delivery is freshly signed", async () => {
  await post("pair", pair);
  const createdAt = now();
  update((db) => {
    db.runs.push({
      id: "run",
      userId: "me",
      choreId: pay,
      status: "waiting_approval",
      startedAt: createdAt,
      steps: [],
    });
    db.approvals.push({
      id: "apr_012345abcdef",
      runId: "run",
      action: "payment",
      payee: clinic,
      amountUsd: 45,
      reason: "copay",
      status: "pending",
      createdAt,
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
  });
  const pending = read().approvals;
  await post("wrong-person", "yes", { person: "stranger" });
  expect(read().approvals).toEqual(pending);
  await post("delayed", "yes", {
    createdAt: new Date(Date.parse(createdAt) - 60_000).toISOString(),
  });
  expect(read().approvals).toEqual(pending);
  expect(read().messages.at(-1)?.text).toContain("won’t go ahead");

  await post("current", "yes");
  expect(read().approvals).toMatchObject([
    { status: "approved", decidedBy: "photon", photonReplyId: "current" },
  ]);
});

it("keeps the initiating request tied to the paired sender across slot choices", async () => {
  await post("bind", pair);
  for (const m of mail) await ingest(m, "me", false);
  await post("q", "book an appointment");
  expect(read().careDialog?.photonRequestIds).toEqual(["q"]);
  await post("refine", "What about Wednesday?");
  expect(read().careDialog?.photonRequestIds).toEqual(["q", "refine"]);
  const { handleCareText } = await import("@/lib/care/dialog");
  const fromWeb = handleCareText("1");
  expect(fromWeb && typeof fromWeb !== "string" && fromWeb.request.kind).toBe(
    "book",
  );
  expect(fromWeb).not.toMatchObject({ photonRequestIds: ["q", "refine"] });
  handleCareText("Book an appointment");
  const fromPhone = handleCareText("2", now(), "reply");
  expect(
    fromPhone && typeof fromPhone !== "string" && fromPhone.photonRequestIds,
  ).toBeUndefined();
});
