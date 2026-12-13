import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { clinic, directory, dispute, pay } from "@/lib/accounts";
import { notify } from "@/lib/adapters/notify";
import { acceptTapback } from "@/lib/adapters/tapback";
import { consentQuestion } from "@/lib/autonomy/consent";
import { phoneQuestion } from "@/lib/autonomy/preflight";
import { config } from "@/lib/config";
import { pairing } from "@/lib/personal/tasks";
import { now, read, update, type Approval, type Message, type Run } from "@/lib/store";
import { approvalPrompt, requestApproval } from "@/lib/trust/approvals";

// Exercise the real pending approval and decision ledger. No notification
// leaves the test process, and no worker consumes the simulated decision.
vi.mock("@/lib/adapters/notify", () => ({ notify: vi.fn() }));
const paired = { spaceId: "private-space", senderId: "agent", personId: "human" };
const projectId = "test-project";
const office = { host: "office.example.org", number: "(415) 555-0123" };
const at = (delta: number) => new Date(Date.now() + delta).toISOString();

beforeEach(() => {
  const { dataDir, photon, trust, appUrl } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-tapback-"));
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.stubEnv("PHOTON_SENDER_ID", paired.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T20:00:00Z"));
  vi.mocked(notify).mockReset();
  config.dataDir = dir;
  config.appUrl = "https://test.example.org";
  config.trust = { ...trust, allowedPayees: [clinic] };
  config.photon = {
    mock: false, projectId, spaceId: paired.spaceId,
    apiKey: "offline-test", webhookSecret: "offline-test",
  };
  update((db) => {
    db.photonSpace = paired;
    db.messages.push({
      channel: "photon", direction: "in", id: "request", at: at(-20_000),
      text: "Can I contact the office?",
      photonOrigin: { ...paired, projectId, sentAt: at(-20_000) },
    });
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    Object.assign(config, { dataDir, photon, trust, appUrl });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

// acceptTapback receives the event after webhook signature verification.
function like(parentMessageId = "offer-provider-id") {
  return {
    type: "message.received",
    data: {
      projectId,
      object: {
        id: randomUUID(), parentMessageId, projectId, createdAt: now(),
        platform: "imessage", status: "received",
        timestamps: { receivedAt: now() },
        space: {
          id: paired.spaceId, kind: "direct",
          participantIds: [paired.personId, paired.senderId],
        },
        sentBy: { kind: "human", id: paired.personId },
        receivedBy: { kind: "agent", id: paired.senderId },
        content: { type: "reaction", kind: "native", reaction: "like" },
      },
    },
  };
}

function offer(overrides: Partial<Message> = {}) {
  update((db) => db.messages.push({
    channel: "photon", direction: "out", id: "offer-local-id",
    providerId: "offer-provider-id", mocked: false,
    text: phoneQuestion, phoneOffer: office, at: at(-10_000), ...overrides,
  }));
}

function pending(amountUsd = 0) {
  const run: Run = {
    id: "run", userId: "me", status: "waiting_approval",
    choreId: amountUsd ? pay : dispute, startedAt: at(-15_000), steps: [],
  };
  const item: Approval = {
    id: "apr_123456789abc", runId: run.id, action: amountUsd ? "payment" : "dispute",
    amountUsd, allowLike: amountUsd === 0, payee: clinic, reason: "test", status: "pending",
    createdAt: at(-5_000), expiresAt: at(55_000),
  };
  update((db) => {
    db.runs.push(run);
    db.approvals.push(item);
    db.messages.push({
      id: "approval-local-id", providerId: "approval-provider-id", at: at(-4_000),
      channel: "photon", direction: "out", mocked: false,
      notification: { purpose: "approval", runId: run.id },
      text: approvalPrompt(item, run),
    });
  });
}

function ignored(event: unknown) {
  const before = read();
  expect(acceptTapback(event)).toBeUndefined();
  expect(read()).toEqual(before);
}

it("answers the exact phone offer once without approving a newer request", () => {
  offer();
  pending();
  const event = like();
  const reply = acceptTapback(event);
  expect(reply?.text).toContain(office.host);
  expect(reply?.text).toContain(office.number);
  expect(reply?.text).toMatch(/consent off/i);
  const db = read();
  expect(db.messages.find((m) => m.id === "offer-local-id")?.phoneOffer?.answeredAt).toBe(now());
  expect(db.messages.at(-1)).toMatchObject({
    id: event.data.object.id, direction: "in", privateKind: "reaction",
    reactionTo: "offer-provider-id", photonOrigin: { ...paired, projectId, sentAt: now() },
  });
  expect(db.approvals[0].status).toBe("pending");
  ignored(event);
  ignored(like());
  event.data.object.parentMessageId = "approval-provider-id";
  ignored(event);
  expect(notify).not.toHaveBeenCalled();
});

it("never transfers a phone-number reaction to a separate SMS opt-in question", () => {
  offer();
  const text = consentQuestion(office.host);
  update((db) => db.messages.push({
    id: "callback-local-id", providerId: "callback-provider-id", mocked: false,
    channel: "photon", direction: "out", at: at(-1_000), text,
    callbackOffer: {
      id: randomUUID(), url: "https://office.example.org/appointments",
      digest: "test-form", contactHash: "test-contact", owner: pairing(db),
      promptHash: createHash("sha256").update(text).digest("hex"),
      expiresAt: Date.now() + 60_000,
    },
  }));
  const before = read().messages.at(-1)!.callbackOffer;
  const result = acceptTapback(like());
  expect(result?.text).toContain(office.number);
  expect(result?.consent).toBeUndefined();
  expect(read().messages.find((m) => m.callbackOffer)?.callbackOffer).toEqual(before);
  expect(read().approvals).toHaveLength(0);
});

it("does not treat a like on arbitrary text or a local ID as approval", () => {
  pending();
  offer({ text: "Would you like me to proceed?" });
  ignored(like());
  ignored(like("approval-local-id"));
  ignored(like("request"));
  ignored(like("unknown"));
  update((db) => {
    db.messages.at(-1)!.text = db.messages[1].text;
  });
  ignored(like());
});

it.each([
  { mocked: true }, { mocked: undefined }, { failed: true }, { direction: "in" },
  { channel: "console" }, { providerId: undefined }, { phoneOffer: undefined },
  { phoneOffer: { ...office, number: "please call" } },
  { phoneOffer: { ...office, host: "https://untrusted.example/path" } },
] satisfies Partial<Message>[])("rejects an invalid phone offer %o", (changes) => {
  offer(changes);
  ignored(like());
});

it("rejects an expired, ambiguous, or previously answered offer", () => {
  offer({ at: at(-3_600_000) });
  ignored(like());
  update((db) => {
    const row = db.messages.at(-1)!;
    row.at = at(-5_000);
    row.phoneOffer!.answeredAt = now();
  });
  ignored(like());
  update((db) => {
    const row = db.messages.at(-1)!;
    delete row.phoneOffer!.answeredAt;
    db.messages.push({ ...row, id: "duplicate-provider-id" });
  });
  ignored(like());
});

it("requires a fresh native like from the paired human and direct iMessage", () => {
  offer({ at: at(-600_000) });
  const event = like();
  const m = event.data.object;
  for (const changes of [
    { createdAt: at(-300_001) }, { createdAt: at(5_000) }, { createdAt: "unknown" },
    { sentBy: { ...m.sentBy, id: "other" } }, { sentBy: { ...m.sentBy, kind: "agent" } },
    { receivedBy: { id: "other" } }, { projectId: "other" }, { platform: "sms" },
    { space: { ...m.space, id: "other" } }, { space: { ...m.space, kind: "group" } },
    { space: { ...m.space, participantIds: [paired.personId, "other"] } },
    { content: { ...m.content, reaction: "love" } }, { content: { ...m.content, action: "remove" } },
    { content: { type: "reaction", kind: "emoji", reaction: "👍" } },
    { content: { type: "text", text: "👍" } }, { deletedAt: now() },
  ]) {
    ignored({ ...event, data: { projectId, object: { ...m, ...changes } } });
  }
  ignored({ ...event, data: { ...event.data, projectId: "other" } });
  config.photon.mock = true;
  ignored(event);
  config.photon.mock = false;
  update((db) => { delete db.photonSpace; });
  ignored(event);
});

it.each([
  ["duplicate participants", { space: { id: paired.spaceId, kind: "direct", participantIds: [paired.personId, paired.personId] } }],
  ["addressed to another agent", { addressedTo: { id: "other" } }],
  ["human recipient", { receivedBy: { id: paired.senderId, kind: "human" } }],
  ["different sender project", { sentBy: { id: paired.personId, kind: "human", projectId: "other" } }],
  ["different recipient project", { receivedBy: { id: paired.senderId, kind: "agent", projectId: "other" } }],
  ["different conversation project", { space: { id: paired.spaceId, kind: "direct", projectId: "other" } }],
  ["different addressed project", { addressedTo: { id: paired.senderId, projectId: "other" } }],
  ["different sender platform", { sentBy: { id: paired.personId, kind: "human", platform: "sms" } }],
  ["different recipient platform", { receivedBy: { id: paired.senderId, kind: "agent", platform: "sms" } }],
  ["different conversation platform", { space: { id: paired.spaceId, kind: "direct", platform: "sms" } }],
  ["different addressed platform", { addressedTo: { id: paired.senderId, platform: "sms" } }],
  ["conflicting text", { content: { type: "reaction", kind: "native", reaction: "like", text: "no" } }],
  ["provider ID collision", { id: "different-provider-id" }],
] as const)("cannot approve with %s", (_label, changes) => {
  pending();
  offer({ providerId: "different-provider-id" });
  const event = like("approval-provider-id");
  ignored({ ...event, data: { projectId, object: { ...event.data.object, ...changes } } });
});

it.each([-300_000, 1_000])("rejects creation or receipt at an offset of %i ms", (offset) => {
  // Use an older parent so a five-minute-old like still postdates the question.
  offer({ at: at(-600_000) });
  const event = like();
  const m = event.data.object;
  ignored({ ...event, data: { projectId, object: { ...m, createdAt: at(offset) } } });
  ignored({ ...event, data: { projectId, object: { ...m, timestamps: { receivedAt: at(offset) } } } });
});

it("rejects a stale receipt even with a fresh reaction creation time", () => {
  pending();
  const event = like("approval-provider-id");
  event.data.object.timestamps.receivedAt = at(-600_000);
  ignored(event);
});

it("does not approve after the user requested cancellation", () => {
  pending();
  update((db) => { db.runs[0].cancelRequested = true; });
  ignored(like("approval-provider-id"));
});

it("records a real pending zero-dollar approval once against its delivered prompt", async () => {
  const account = directory().find((a) => a.id === "therapy")!;
  update((db) => {
    db.families.me = {
      sources: [], history: [],
      facts: {
        therapy: { key: "therapy", text: clinic, payee: clinic, source: "test", portal: account.url },
      },
    };
    db.runs.push({
      id: "run", userId: "me", status: "running", choreId: dispute,
      startedAt: at(-20_000), steps: [],
    });
  });
  const event = like("approval-provider-id");
  vi.mocked(notify).mockImplementationOnce(async (text, notification) => {
    expect(read().approvals[0].status).toBe("pending");
    expect(text).toContain("👍");
    update((db) => db.messages.push({
      id: "approval-local-id", providerId: event.data.object.parentMessageId,
      text, notification, channel: "photon", direction: "out", mocked: false, at: now(),
    }));
    expect(acceptTapback(event)?.text).toBeTruthy();
  });
  const result = await requestApproval({
    runId: "run", action: "dispute", amountUsd: 0, payee: clinic, reason: "duplicate",
  }, { waitMs: 500 });
  expect(result).toMatchObject({
    status: "approved", decidedBy: "photon", photonReplyId: event.data.object.id,
  });
  expect(result.used).toBeFalsy();
  ignored(event);
  ignored(like("approval-provider-id"));
  expect(notify).toHaveBeenCalledTimes(1);
});

it.each([0.01, 45])("never approves a $%s payment", (amount) => {
  pending(amount);
  ignored(like("approval-provider-id"));
});

it("requires a single current approval matching the delivered question", () => {
  pending();
  const event = like("approval-provider-id");
  const m = event.data.object;
  ignored({ ...event, data: { projectId, object: { ...m, createdAt: at(-4_001) } } });
  const original = read();
  for (const changes of [
    { text: "Are you sure?" }, { notification: undefined }, { failed: true },
    { notification: { purpose: "result", runId: "run" } },
    { notification: { purpose: "approval", runId: "other" } },
  ] satisfies Partial<Message>[]) {
    update((db) => { db.messages[1] = { ...original.messages[1], ...changes }; });
    ignored(event);
  }
  for (const changes of [
    { status: "denied" }, { used: true }, { expiresAt: now() }, { createdAt: at(-1_000) },
  ] satisfies Partial<Approval>[]) {
    update((db) => {
      db.messages = original.messages;
      db.approvals[0] = { ...original.approvals[0], ...changes };
    });
    ignored(event);
  }
  update((db) => {
    db.approvals = [original.approvals[0], { ...original.approvals[0], id: "apr_aaaaaaaaaaaa" }];
  });
  ignored(event);
  for (const changes of [
    { endedAt: now() }, { status: "failed" }, { userId: "someone-else" },
  ] satisfies Partial<Run>[]) {
    update((db) => {
      db.approvals = original.approvals;
      db.runs[0] = { ...original.runs[0], ...changes };
    });
    ignored(event);
  }
});

it("only a webhook can answer the isolated phone number check, once", async () => {
  const { numberCheckQuestion } = await import("@/lib/autonomy/preflight");
  offer({ text: numberCheckQuestion });
  pending();
  const event = like();
  expect(acceptTapback(event, "poll")).toBeUndefined();
  expect(acceptTapback(event)).toBeUndefined();
  expect(acceptTapback(event, "webhook")?.text).toContain(office.number);
  expect(acceptTapback(event, "webhook")).toBeUndefined();
  expect(read().messages.at(-1)?.reactionSource).toBe("webhook");
  expect(read().approvals[0].status).toBe("pending");
});

it("never turns a reaction into approval on a text-only review", () => {
  pending();
  update(db => {
    const a = db.approvals[0];
    delete a.allowLike;
    db.messages.at(-1)!.text = approvalPrompt(a, db.runs[0]);
  });
  ignored(like("approval-provider-id"));
});
