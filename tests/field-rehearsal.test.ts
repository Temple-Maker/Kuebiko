import { createHash, createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { consumeRehearsal } from "@/lib/adapters/field-rehearsal";
import { config } from "@/lib/config";
import { pairing } from "@/lib/personal/tasks";
import { read, update } from "@/lib/store";

const pin = { personId: "person", senderId: "agent", spaceId: "direct" };
const projectId = "project";
const parent = "rehearsal-prompt";
const messageId = "private-reply-id";
const messageHash = createHash("sha256").update(messageId).digest("hex");
const at = (offset = 0) => new Date(Date.now() + offset).toISOString();
const file = (name: string) =>
  path.join(config.dataDir, "field-rehearsal", name);
const stored = (name: string) =>
  JSON.parse(fs.readFileSync(file(name), "utf8"));
const apply = vi.fn<(digits: string) => Promise<boolean>>();

function target(patch: Record<string, unknown> = {}) {
  fs.mkdirSync(file(""), { recursive: true, mode: 0o700 });
  const createdAt = Date.now() - 600_000;
  fs.writeFileSync(
    file("target.json"),
    JSON.stringify({
      parent,
      owner: pairing(read()),
      createdAt,
      expiresAt: createdAt + 3_600_000,
      ...patch,
    }),
    { mode: 0o600 },
  );
}

function event(patch: Record<string, unknown> = {}) {
  return {
    type: "message.received",
    data: {
      projectId,
      object: {
        id: messageId,
        parentMessageId: parent,
        projectId,
        platform: "imessage",
        status: "received",
        deletedAt: null,
        createdAt: at(-500),
        timestamps: { receivedAt: at(-600) },
        space: {
          id: pin.spaceId,
          kind: "direct",
          participantIds: [pin.senderId, pin.personId],
        },
        sentBy: { id: pin.personId, kind: "human" },
        receivedBy: { id: pin.senderId, kind: "agent" },
        content: { type: "text", format: "plain", text: "(202) 555-0100" },
        ...patch,
      },
    },
  };
}

beforeEach(() => {
  const { photon, dataDir } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "field-rehearsal-"));
  config.dataDir = dir;
  config.photon = {
    projectId,
    spaceId: pin.spaceId,
    mock: false,
    webhookSecret: "synthetic",
    apiKey: "synthetic",
  };
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T20:00:00Z"));
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  apply.mockReset().mockResolvedValue(true);
  update((db) => {
    db.photonSpace = pin;
  });
  const ledger = path.join(dir, "db.json");
  const before = fs.readFileSync(ledger, "utf8");
  return () => {
    const after = fs.readFileSync(ledger, "utf8");
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    Object.assign(config, { photon, dataDir });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
    expect(after).toBe(before);
  };
});

async function ignored(payload: unknown) {
  expect(await consumeRehearsal(payload, apply)).toBe(true);
  expect(apply).not.toHaveBeenCalled();
  expect(fs.readdirSync(file(""))).toEqual(["target.json"]);
}

it("stays off without a target and leaves unrelated or unthreaded traffic alone", async () => {
  expect(await consumeRehearsal(event(), apply)).toBe(false);
  expect(fs.existsSync(file(""))).toBe(false);
  target();
  for (const payload of [
    null,
    {},
    event({ parentMessageId: undefined }),
    event({ parentMessageId: "other" }),
    event({ parentMessageId: parent + " " }),
  ])
    expect(await consumeRehearsal(payload, apply)).toBe(false);
  expect(apply).not.toHaveBeenCalled();
  expect(fs.readdirSync(file(""))).toEqual(["target.json"]);
});

it.each([
  ["(202) 555-0100", "2025550100"],
  ["2025550199", "2025550199"],
  ["202-555-0132", "2025550132"],
  ["+1 (202) 555-0145", "2025550145"],
])(
  "passes only normalized fictional digits for %s and stores opaque receipts",
  async (text, digits) => {
    target();
    const before = fs.readFileSync(file("target.json"), "utf8");
    const when = Date.now();
    apply.mockImplementationOnce(async () => {
      expect(stored("claim.json")).toEqual({ messageHash, at: when });
      expect(fs.existsSync(file("outcome.json"))).toBe(false);
      vi.setSystemTime(when + 300);
      return true;
    });
    expect(
      await consumeRehearsal(event({ content: { type: "text", text } }), apply),
    ).toBe(true);
    expect(apply).toHaveBeenCalledExactlyOnceWith(digits);
    expect(stored("claim.json")).toEqual({ messageHash, at: when });
    expect(stored("outcome.json")).toEqual({
      messageHash,
      at: when + 300,
      applied: true,
    });
    expect(fs.readFileSync(file("target.json"), "utf8")).toBe(before);
    expect(fs.readdirSync(file("")).sort()).toEqual([
      "claim.json",
      "outcome.json",
      "target.json",
    ]);
    for (const name of ["claim.json", "outcome.json"])
      expect(fs.statSync(file(name)).mode & 0o777).toBe(0o600);
  },
);

it.each([
  "2025550099",
  "2025550200",
  "2015550100",
  "2025560100",
  "20255501000",
  "Call 202-555-0100",
  "202-555-0100 ext 1",
  "2025550100 2025550101",
  "2025550100\n",
  "20255501\u200B00",
  "👍",
  "yes",
  "",
])(
  "consumes invalid text privately without reserving the attempt (%j)",
  async (text) => {
    target();
    await ignored(event({ content: { type: "text", text } }));
  },
);

it("blocks forged envelopes, edited content and mixed or non-text messages before normal logging", async () => {
  target();
  const original = event();
  await ignored({ ...original, type: "message.updated" });
  await ignored({
    ...original,
    data: { ...original.data, projectId: "other" },
  });
  const m = original.data.object;
  for (const patch of [
    { id: "" },
    { id: parent },
    { projectId: "other" },
    { platform: "sms" },
    { deletedAt: at() },
    { status: "failed" },
    { sentBy: { ...m.sentBy, id: "other" } },
    { sentBy: { ...m.sentBy, kind: "agent" } },
    { sentBy: { ...m.sentBy, projectId: "other" } },
    { receivedBy: { id: "other" } },
    { receivedBy: { ...m.receivedBy, kind: "human" } },
    { receivedBy: { ...m.receivedBy, platform: "sms" } },
    { addressedTo: { id: "other" } },
    { space: { ...m.space, kind: "group" } },
    { space: { ...m.space, id: "other" } },
    { space: { ...m.space, projectId: "other" } },
    { space: { ...m.space, participantIds: [pin.personId, pin.personId] } },
    {
      space: {
        ...m.space,
        participantIds: [pin.personId, pin.senderId, "other"],
      },
    },
    { content: { type: "reaction", reaction: "like" } },
    { content: { type: "group", parts: [m.content] } },
    { content: { ...m.content, attachmentId: "extra" } },
    { content: { ...m.content, format: "html" } },
    { content: null },
  ])
    await ignored(event(patch));
  expect(await consumeRehearsal(original, apply)).toBe(true);
  expect(apply).toHaveBeenCalledOnce();
});

it("rejects an unpaired target or a change of project, sender, space or mode", async () => {
  target({ owner: "a".repeat(64) });
  await ignored(event());
  target();
  const p = config.photon;
  for (const patch of [
    { projectId: "other" },
    { spaceId: "other" },
    { mock: true },
  ]) {
    config.photon = { ...p, ...patch };
    await ignored(event());
  }
  config.photon = p;
  vi.stubEnv("PHOTON_SENDER_ID", "different");
  await ignored(event());
});

it("keeps stale, premature, future and malformed replies private without an action", async () => {
  target();
  for (const patch of [
    { createdAt: at(-300000), timestamps: undefined },
    { createdAt: at(1) },
    { createdAt: "yesterday" },
    { timestamps: { receivedAt: at(1) } },
    { timestamps: { receivedAt: at(-300000) } },
    { timestamps: { receivedAt: at(-12000) } },
    { timestamps: { receivedAt: "yesterday" } },
  ])
    await ignored(event(patch));
  for (const patch of [
    { createdAt: Date.now() - 500 },
    { createdAt: Date.now() + 1 },
    { expiresAt: Date.now() },
    { expiresAt: Date.now() + 3_000_001 },
    { owner: "bad" },
    { createdAt: "not a timestamp" },
  ]) {
    target(patch);
    await ignored(event());
  }
});

it("claims before awaiting and consumes competing replies as well as duplicate deliveries", async () => {
  target();
  let finish!: (ok: boolean) => void;
  apply.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        finish = resolve;
      }),
  );
  const first = consumeRehearsal(event(), apply);
  expect(await consumeRehearsal(event({ id: "different" }), apply)).toBe(true);
  expect(fs.existsSync(file("outcome.json"))).toBe(false);
  finish(true);
  expect(await first).toBe(true);
  expect(await consumeRehearsal(event(), apply)).toBe(true);
  expect(apply).toHaveBeenCalledOnce();
  expect(stored("outcome.json")).toEqual({
    messageHash,
    at: Date.now(),
    applied: true,
  });
});

it.each(["returned false", "threw"])(
  "never leaks input or retries after the callback %s",
  async (mode) => {
    target();
    apply.mockImplementationOnce(async (digits) => {
      if (mode === "threw") throw Error("private " + digits);
      return false;
    });
    expect(await consumeRehearsal(event(), apply)).toBe(true);
    expect(await consumeRehearsal(event({ id: "second" }), apply)).toBe(true);
    expect(apply).toHaveBeenCalledOnce();
    expect(stored("outcome.json")).toEqual({
      messageHash,
      at: Date.now(),
      applied: false,
    });
  },
);

it("does not publish a late outcome into a replacement rehearsal", async () => {
  target();
  apply.mockImplementationOnce(async () => {
    target({ parent: "new-prompt" });
    return true;
  });
  expect(await consumeRehearsal(event(), apply)).toBe(true);
  expect(apply).toHaveBeenCalledOnce();
  expect(stored("claim.json")).toEqual({ messageHash, at: Date.now() });
  expect(fs.existsSync(file("outcome.json"))).toBe(false);
});

it("applies once when optional snapshots and timestamps are absent", async () => {
  target();
  const lean = event({
    space: { id: pin.spaceId, kind: "direct" },
    receivedBy: { id: pin.senderId },
    content: { type: "text", text: "2025550105" },
    timestamps: undefined,
    status: undefined,
    deletedAt: undefined,
    projectId: undefined,
  });
  expect(await consumeRehearsal(lean, apply)).toBe(true);
  expect(apply).toHaveBeenCalledExactlyOnceWith("2025550105");
});

it.each(["claim.json", "outcome.json"])(
  "never replaces an existing %s after an interruption",
  async (name) => {
    target();
    fs.writeFileSync(file(name), "{}");
    expect(await consumeRehearsal(event(), apply)).toBe(true);
    expect(fs.readFileSync(file(name), "utf8")).toBe("{}");
    expect(apply).not.toHaveBeenCalled();
  },
);

it("checks the signature and consumes only the matching correction ahead of general chat", async () => {
  const { POST } = await import("@/app/api/photon/webhook/route");
  const replica = await import("@/lib/autonomy/field-copy");
  const once = vi.spyOn(replica, "applyReplica").mockResolvedValue(true);
  target();
  const body = JSON.stringify(event());
  const timestamp = String(Math.floor(Date.now() / 1000));
  const request = (raw: string) => {
    const id = "correction-hook";
    const signature = createHmac("sha256", Buffer.from("synthetic", "base64"))
      .update([id, timestamp, body].join("."))
      .digest("base64");
    return new Request("https://app.invalid/api/photon/webhook", {
      method: "POST",
      body: raw,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": timestamp,
        "webhook-signature": "v1," + signature,
      },
    });
  };
  try {
    expect((await POST(request(body + " "))).status).toBe(401);
    expect(once).not.toHaveBeenCalled();
    for (let i = 0; i < 2; i++)
      expect((await POST(request(body))).status).toBe(200);
    expect(once).toHaveBeenCalledExactlyOnceWith("2025550100");
    expect(stored("outcome.json")).toEqual({
      messageHash,
      at: Date.now(),
      applied: true,
    });
    expect(read().messages).toHaveLength(0);
  } finally {
    once.mockRestore();
  }
});

it("keeps a retired rehearsal private and accepts only the new question’s exact sample", async () => {
  target({ retired: ["earlier"], expectedSuffix: "0142" });
  apply.mockResolvedValue(true);
  const content = { type: "text", format: "plain", text: "202-555-0142" };
  expect(
    await consumeRehearsal(
      event({ parentMessageId: "earlier", content }),
      apply,
    ),
  ).toBe(true);
  expect(await consumeRehearsal(event(), apply)).toBe(true);
  expect(apply).not.toHaveBeenCalled();
  expect(await consumeRehearsal(event({ content }), apply)).toBe(true);
  expect(apply).toHaveBeenCalledExactlyOnceWith("2025550142");
});

function signed(payload: unknown, id = "practice-hook") {
  const body = JSON.stringify(payload);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from("synthetic", "base64");
  const signature = createHmac("sha256", key)
    .update([id, timestamp, body].join("."))
    .digest("base64");
  return new Request("https://app.invalid/api/photon/webhook", {
    method: "POST",
    body,
    headers: {
      "webhook-id": id,
      "webhook-timestamp": timestamp,
      "webhook-signature": "v1," + signature,
    },
  });
}

function dispatched(id: string, content: unknown) {
  const identity = { projectId, platform: "imessage", metadata: {}, details: {} };
  return Response.json(
    {
      ...identity,
      id,
      createdAt: at(),
      updatedAt: at(),
      deletedAt: null,
      status: "dispatched",
      timestamps: { dispatchedAt: at() },
      space: {
        ...identity,
        id: pin.spaceId,
        kind: "direct",
        participantIds: [pin.personId, pin.senderId],
      },
      sentBy: {
        ...identity,
        id: pin.senderId,
        kind: "agent",
        handle: "assistant",
      },
      content,
    },
    { status: 202 },
  );
}

const browserPath =
  process.env.CHROME_PATH ||
  (process.platform === "darwin"
    ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
    : "/usr/bin/chromium");
it.skipIf(!fs.existsSync(browserPath))(
  "runs signed correction through the offline browser and asks once without authorizing an action",
  async () => {
    vi.stubEnv("FAMILY_OFFLINE", "0");
    const { POST } = await import("@/app/api/photon/webhook/route");
    const { practiceQuestion } = await import(
      "@/lib/adapters/practice-question"
    );
    target({ askAfterCorrection: true, expectedSuffix: "0100" });
    fs.writeFileSync(
      file("shape.json"),
      JSON.stringify({
        types: ["email", "text", "tel", "checkbox", "textarea"],
      }),
    );
    const checks: unknown[] = [];
    const transport = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        const body = await req.json();
        checks.push([
          req.method,
          req.headers.get("idempotency-key"),
          body,
          stored("outcome.json").applied,
        ]);
        return dispatched("practice-question", body.content);
      },
    );
    vi.stubGlobal("fetch", transport);
    for (let n = 0; n < 2; n++)
      expect((await POST(signed(event()))).status).toBe(200);
    expect(checks).toEqual([
      [
        "POST",
        "rehearsal-" + messageHash,
        {
          spaceId: pin.spaceId,
          senderId: pin.senderId,
          content: { type: "text", format: "plain", text: practiceQuestion },
        },
        true,
      ],
    ]);
    expect(practiceQuestion).toMatch(
      /^Simulation only.*phone.*cleared.*resubmit.*\?/i,
    );
    expect(stored("question.json")).toMatchObject({
      messageHash,
      providerId: "practice-question",
    });
    for (const content of [
      { type: "text", text: "yes" },
      { type: "reaction", kind: "native", reaction: "like" },
    ]) {
      await POST(
        signed(
          event({
            id: "response",
            parentMessageId: "practice-question",
            content,
          }),
        ),
      );
    }
    expect(transport).toHaveBeenCalledOnce();
    expect(read().messages).toHaveLength(0);
  },
  30000,
);

it.each([
  "wrong number",
  "failed validation",
  "expired during check",
  "uncertain send",
  "retired target",
])("does not repeat or send on %s", async (failure) => {
  const question = await import("@/lib/adapters/practice-question");
  const send = vi
    .spyOn(question, "sendPracticeQuestion")
    .mockRejectedValue(Error("unknown"));
  target({
    askAfterCorrection: true,
    expectedSuffix: failure === "wrong number" ? "0191" : "0100",
  });
  apply.mockImplementationOnce(async () => {
    if (failure === "expired during check") vi.advanceTimersByTime(301000);
    if (failure === "retired target")
      target({ parent: "new-target", retired: [parent] });
    return failure !== "failed validation";
  });
  await consumeRehearsal(event(), apply, "signed-test");
  await consumeRehearsal(event(), apply, "signed-test");
  expect(send).toHaveBeenCalledTimes(failure === "uncertain send" ? 1 : 0);
  expect(fs.existsSync(file("question.json"))).toBe(false);
});

function armedPractice(retired?: string[]) {
  target({ askAfterCorrection: true, expectedSuffix: "0100", retired });
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  const save = (name: string, details: object) =>
    fs.writeFileSync(file(name + ".json"), JSON.stringify(details));
  const now = Date.now();
  save("claim", {
    messageHash,
    webhookHash: hash("signed-previous"),
    at: now - 50000,
  });
  save("outcome", { messageHash, applied: true, at: now - 49000 });
  save("question", {
    messageHash,
    providerId: "test-practice",
    at: now - 48000,
  });
  save("practice-gate", {
    messageHash,
    owner: pairing(read()),
    parent: "test-practice",
    targetHash: hash(fs.readFileSync(file("target.json"), "utf8")),
    start: now - 1000,
    expires: now + 90000,
  });
  return event({
    id: "reaction",
    parentMessageId: "test-practice",
    content: { type: "reaction", kind: "native", reaction: "like" },
  });
}

it("accepts one signed native like on an explicitly armed offline question, with no chat response", async () => {
  const { POST } = await import("@/app/api/photon/webhook/route");
  const sim = await import("@/lib/autonomy/practice-submit");
  const run = vi.spyOn(sim, "simulateOnce").mockResolvedValue(true);
  const payload = armedPractice();
  const invalid = signed(payload);
  invalid.headers.delete("webhook-signature");
  expect((await POST(invalid)).status).toBe(401);
  expect(run).not.toHaveBeenCalled();
  await Promise.all([POST(signed(payload)), POST(signed(payload))]);
  await POST(
    signed({
      ...payload,
      data: {
        ...payload.data,
        object: { ...payload.data.object, id: "second" },
      },
    }),
  );
  expect(run).toHaveBeenCalledExactlyOnceWith("0100");
  expect(stored("practice-result.json")).toMatchObject({
    count: 1,
    messageHash: createHash("sha256").update("reaction").digest("hex"),
  });
  expect(read().messages).toEqual([]);
});

it.each([
  "disarmed",
  "wrong parent",
  "typed",
  "other owner",
  "withdrawn",
  "before activation",
  "other correction",
  "changed target",
  "changed pairing",
  "already claimed",
  "invalid correction",
  "no webhook",
])("doesn't simulate another submission on %s", async (mode) => {
  const sim = await import("@/lib/autonomy/practice-submit");
  const run = vi.spyOn(sim, "simulateOnce").mockResolvedValue(true);
  const payload = armedPractice();
  const m = payload.data.object as Record<string, unknown>;
  const patch = (name: string, fields: object) =>
    fs.writeFileSync(
      file(name),
      JSON.stringify({ ...stored(name), ...fields }),
    );
  if (mode === "disarmed") fs.unlinkSync(file("practice-gate.json"));
  if (mode === "wrong parent") m.parentMessageId = "different";
  if (mode === "typed") m.content = { type: "text", text: "yes" };
  if (mode === "other owner") m.sentBy = { id: "other", kind: "human" };
  if (mode === "withdrawn")
    m.content = {
      type: "reaction",
      kind: "native",
      reaction: "like",
      action: "remove",
    };
  if (mode === "before activation") m.createdAt = at(-1900);
  if (mode === "other correction")
    patch("outcome.json", { messageHash: "a".repeat(64) });
  if (mode === "changed target")
    patch("target.json", { expectedSuffix: "0101" });
  if (mode === "changed pairing")
    patch("practice-gate.json", { owner: "a".repeat(64) });
  if (mode === "already claimed")
    fs.writeFileSync(file("practice-claim.json"), "{}");
  if (mode === "invalid correction") patch("outcome.json", { applied: false });
  await consumeRehearsal(
    payload,
    apply,
    mode === "no webhook" ? undefined : "verified-event",
  );
  expect(run).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
  expect(fs.existsSync(file("practice-result.json"))).toBe(false);
});

const nextParent = "renewed-practice";
const like = { type: "reaction", kind: "native", reaction: "like" };
function renewedPractice(retired?: string[]) {
  armedPractice(retired);
  vi.setSystemTime(stored("target.json").expiresAt + 60_000);
  const start = Date.now() - 1000;
  const gate = {
    ...stored("practice-gate.json"),
    parent: nextParent,
    start,
    expires: start + 1_200_000,
  };
  fs.writeFileSync(file("practice-gate-2.json"), JSON.stringify(gate));
  return { gate, payload: event({ id: "new-like", parentMessageId: nextParent, content: like }) };
}

const confirmationId = "practice-confirmation-reply";
const confirmationClaim = "practice-confirmation-claim-2.json";
const confirmationResult = "practice-confirmation-2.json";
const thirdParent = "third-practice";
const thirdConfirmationId = "third-confirmation-reply";
function confirmationTransport(attempt: 2 | 3 = 2) {
  vi.stubEnv("FAMILY_OFFLINE", "0");
  const requests: unknown[] = [];
  const send = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = await request.json();
    requests.push({
      method: request.method,
      key: request.headers.get("idempotency-key"),
      body,
      claimed: fs.existsSync(file(`practice-confirmation-claim-${attempt}.json`)),
      count: stored(`practice-result-${attempt}.json`).count,
    });
    return dispatched(attempt === 3 ? thirdConfirmationId : confirmationId, body.content);
  });
  vi.stubGlobal("fetch", send);
  return { requests, send };
}

function practiceReceipt(reaction = "new-like", prompt = nextParent, hook = "practice-hook") {
  const hash = (s: string) => createHash("sha256").update(s).digest("hex");
  return {
    messageHash: hash(reaction),
    questionHash: hash(prompt),
    webhookHash: hash(hook),
    at: Date.now(),
  };
}

function successfulPractice(retired?: string[]) {
  const { gate } = renewedPractice(retired);
  const receipt = practiceReceipt();
  fs.writeFileSync(file("practice-claim-2.json"), JSON.stringify({ ...receipt, at: Date.now() - 100 }));
  fs.writeFileSync(file("practice-result-2.json"), JSON.stringify({ ...receipt, count: 1 }));
  return gate;
}

it.skipIf(!fs.existsSync(browserPath))(
  "takes one signed reaction through the offline copy and confirms once despite concurrent deliveries",
  async () => {
    vi.restoreAllMocks();
    const { send, requests } = confirmationTransport();
    const { POST } = await import("@/app/api/photon/webhook/route");
    const { notifyPracticeSuccess } = await import("@/lib/adapters/practice-confirmation");
    const sim = await import("@/lib/autonomy/practice-submit");
    const run = vi.spyOn(sim, "simulateOnce");
    const { payload } = renewedPractice();
    fs.writeFileSync(
      file("shape.json"),
      JSON.stringify({ types: ["text", "email", "tel", "textarea", "checkbox"] }),
    );
    await Promise.all([POST(signed(payload)), POST(signed(payload))]);
    expect(send).toHaveBeenCalledOnce();
    await notifyPracticeSuccess();
    await POST(signed(payload, "redelivery"));
    expect(run).toHaveBeenCalledExactlyOnceWith("0100");
    expect(send).toHaveBeenCalledOnce();
    expect(requests).toMatchObject([{ claimed: true, count: 1 }]);
    expect(stored(confirmationResult)).toMatchObject({
      ...practiceReceipt(),
      resultHash: createHash("sha256")
        .update(fs.readFileSync(file("practice-result-2.json")))
        .digest("hex"),
      providerId: confirmationId,
    });
    expect(read().messages).toHaveLength(0);
  },
  30000,
);

it("confirms one signed like on the renewed prompt once, even with duplicates and catch-up", async () => {
  const { requests, send } = confirmationTransport();
  const { POST } = await import("@/app/api/photon/webhook/route");
  const { notifyPracticeSuccess, practiceConfirmation } = await import("@/lib/adapters/practice-confirmation");
  const sim = await import("@/lib/autonomy/practice-submit");
  const run = vi.spyOn(sim, "simulateOnce").mockClear().mockResolvedValue(true);
  const { payload } = renewedPractice();
  const previous = fs.readdirSync(file("")).map((name) =>
    [name, fs.readFileSync(file(name), "utf8")] as const,
  );
  const unsigned = signed(payload);
  unsigned.headers.delete("webhook-signature");
  expect((await POST(unsigned)).status).toBe(401);
  expect(run).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  const responses = await Promise.all([POST(signed(payload)), POST(signed(payload))]);
  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  expect(send).toHaveBeenCalledOnce();
  const other = event({ id: "another-like", parentMessageId: nextParent, content: like });
  expect((await POST(signed(other, "other-hook"))).status).toBe(200);
  await notifyPracticeSuccess();
  for (const content of [like, { type: "text", text: "yes" }]) {
    const reply = event({ id: "reply-" + content.type, parentMessageId: confirmationId, content });
    expect((await POST(signed(reply, "reply-hook-" + content.type))).status).toBe(200);
  }
  expect(run).toHaveBeenCalledExactlyOnceWith("0100");
  const receipt = practiceReceipt();
  expect(send).toHaveBeenCalledOnce();
  expect(requests).toEqual([{
    method: "POST",
    key: "practice-confirmation-" + receipt.questionHash,
    body: {
      spaceId: pin.spaceId,
      senderId: pin.senderId,
      content: { type: "text", format: "plain", text: practiceConfirmation },
    },
    claimed: true,
    count: 1,
  }]);
  expect(stored(confirmationResult)).toMatchObject({ providerId: confirmationId });
  expect(stored("practice-claim-2.json")).toEqual(receipt);
  expect(stored("practice-result-2.json")).toEqual({ ...receipt, count: 1 });
  for (const [name, raw] of previous)
    expect(fs.readFileSync(file(name), "utf8")).toBe(raw);
  expect(fs.existsSync(file("practice-claim.json"))).toBe(false);
  expect(fs.existsSync(file("practice-result.json"))).toBe(false);
  expect(read().messages).toEqual([]);
});

it("records a failed signed simulation without confirming it", async () => {
  const { send } = confirmationTransport();
  const { POST } = await import("@/app/api/photon/webhook/route");
  const sim = await import("@/lib/autonomy/practice-submit");
  const run = vi.spyOn(sim, "simulateOnce").mockClear().mockResolvedValue(false);
  const { payload } = renewedPractice();
  expect((await POST(signed(payload))).status).toBe(200);
  expect(run).toHaveBeenCalledExactlyOnceWith("0100");
  expect(stored("practice-result-2.json").count).toBe(0);
  expect(send).not.toHaveBeenCalled();
  expect(fs.existsSync(file(confirmationClaim))).toBe(false);
});

it("catches up on a verified practice result exactly once without changing the simulation", async () => {
  const { send, requests } = confirmationTransport();
  const { notifyPracticeSuccess } = await import("@/lib/adapters/practice-confirmation");
  successfulPractice();
  const original = stored("practice-result-2.json");
  await Promise.all([notifyPracticeSuccess(), notifyPracticeSuccess()]);
  const receipt = stored(confirmationResult);
  await notifyPracticeSuccess();
  expect(send).toHaveBeenCalledOnce();
  expect(requests).toMatchObject([{
    key: "practice-confirmation-" + original.questionHash,
    claimed: true,
    count: 1,
  }]);
  expect(receipt.providerId).toBe(confirmationId);
  expect(stored(confirmationResult)).toEqual(receipt);
  expect(stored("practice-result-2.json")).toEqual(original);
});

it.each([
  "missing claim", "messageHash", "webhookHash", "questionHash", "failed", "extra",
  "early claim", "reversed time", "future result", "expired", "changed target",
  "changed owner", "first claimed", "first completed", "mock", "missing key", "offline",
])("skips confirmation catch-up on %s", async (reason) => {
  const { send } = confirmationTransport();
  const { notifyPracticeSuccess } = await import("@/lib/adapters/practice-confirmation");
  const gate = successfulPractice();
  const claim = "practice-claim-2.json";
  const result = "practice-result-2.json";
  const patch = (name: string, fields: object) =>
    fs.writeFileSync(file(name), JSON.stringify({ ...stored(name), ...fields }));
  if (reason === "missing claim") fs.unlinkSync(file(claim));
  if (reason.endsWith("Hash")) patch(claim, { [reason]: "a".repeat(64) });
  if (reason === "failed") patch(result, { count: 0 });
  if (reason === "extra") patch(result, { count: 2 });
  if (reason === "early claim") patch(claim, { at: gate.start - 1 });
  if (reason === "reversed time") patch(result, { at: Date.now() - 200 });
  if (reason === "future result") patch(result, { at: Date.now() + 1 });
  if (reason === "expired") vi.setSystemTime(gate.expires);
  if (reason === "changed target") patch("target.json", { expectedSuffix: "0199" });
  if (reason === "changed owner") patch("practice-gate-2.json", { owner: "c".repeat(64) });
  if (reason === "first claimed") fs.writeFileSync(file("practice-claim.json"), "{}");
  if (reason === "first completed") fs.writeFileSync(file("practice-result.json"), "{}");
  if (reason === "mock") config.photon.mock = true;
  if (reason === "missing key") config.photon.apiKey = "";
  if (reason === "offline") vi.stubEnv("FAMILY_OFFLINE", "1");
  await notifyPracticeSuccess();
  expect(send).not.toHaveBeenCalled();
  expect(fs.existsSync(file(confirmationClaim))).toBe(false);
  expect(fs.existsSync(file(confirmationResult))).toBe(false);
});

it("keeps an uncertain confirmation claimed without retrying or recording a delivery", async () => {
  const { send } = confirmationTransport();
  const { notifyPracticeSuccess } = await import("@/lib/adapters/practice-confirmation");
  successfulPractice();
  send.mockRejectedValue(new DOMException("Uncertain delivery", "TimeoutError"));
  await notifyPracticeSuccess();
  expect(fs.existsSync(file(confirmationClaim))).toBe(true);
  await notifyPracticeSuccess();
  expect(send).toHaveBeenCalledOnce();
  expect(fs.existsSync(file(confirmationResult))).toBe(false);
  expect(stored("practice-result-2.json").count).toBe(1);
});

it.each([
  "original claim", "original result", "overlap", "touching", "too long", "expired",
  "retired", "same parent", "wrong owner", "wrong target", "wrong correction",
  "changed question", "failed correction", "changed claim", "missing target", "changed target",
])("keeps a renewed practice reply private without simulation on %s", async (mode) => {
  const sim = await import("@/lib/autonomy/practice-submit");
  const run = vi.spyOn(sim, "simulateOnce").mockClear().mockResolvedValue(true);
  const { gate, payload } = renewedPractice(mode === "retired" ? [nextParent] : []);
  const first = stored("practice-gate.json");
  const patch = (name: string, fields: object) =>
    fs.writeFileSync(file(name), JSON.stringify({ ...stored(name), ...fields }));
  if (mode === "original claim") fs.writeFileSync(file("practice-claim.json"), "{}");
  if (mode === "original result") fs.writeFileSync(file("practice-result.json"), "{}");
  if (mode === "overlap" || mode === "touching") {
    gate.start = first.expires - Number(mode === "overlap");
    gate.expires = gate.start + 90_000;
    vi.setSystemTime(first.expires + 5000);
  }
  if (mode === "too long") gate.expires++;
  if (mode === "expired") gate.expires = Date.now();
  if (mode === "same parent") gate.parent = first.parent;
  if (mode === "wrong owner") gate.owner = "a".repeat(64);
  if (mode === "wrong target") gate.targetHash = "a".repeat(64);
  if (mode === "wrong correction") gate.messageHash = "a".repeat(64);
  if (mode === "changed question") patch("question.json", { providerId: "changed" });
  if (mode === "failed correction") patch("outcome.json", { applied: false });
  if (mode === "changed claim") patch("claim.json", { messageHash: "b".repeat(64) });
  if (mode === "missing target") fs.unlinkSync(file("target.json"));
  if (mode === "changed target") patch("target.json", { expectedSuffix: "0199" });
  fs.writeFileSync(file("practice-gate-2.json"), JSON.stringify(gate));
  const fresh = event({ id: payload.data.object.id, parentMessageId: gate.parent, content: like });
  expect(await consumeRehearsal(fresh, apply, "hook")).toBe(true);
  expect(run).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
  expect(fs.existsSync(file("practice-claim-2.json"))).toBe(false);
  expect(fs.existsSync(file("practice-result-2.json"))).toBe(false);
});

it("silently consumes stale, unpaired, typed and withdrawn responses to a renewed prompt", async () => {
  const { POST } = await import("@/app/api/photon/webhook/route");
  const sim = await import("@/lib/autonomy/practice-submit");
  const run = vi.spyOn(sim, "simulateOnce").mockClear().mockResolvedValue(true);
  const { payload } = renewedPractice();
  expect(await consumeRehearsal(payload, apply)).toBe(true);
  for (const patch of [
    { createdAt: at(-1001) },
    { timestamps: { receivedAt: at(-1001) } },
    { createdAt: at(-300001), timestamps: undefined },
    { sentBy: { id: "other", kind: "human" } },
    { content: { type: "text", text: "yes" } },
    { content: { ...like, action: "remove" } },
    { content: { ...like, reaction: "love" } },
    { parentMessageId: "test-practice" },
  ]) {
    const input = event({ id: "invalid-like", parentMessageId: nextParent, content: like, ...patch });
    expect((await POST(signed(input))).status).toBe(200);
  }
  expect(run).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
  expect(read().messages).toEqual([]);
  expect(fs.existsSync(file("practice-claim-2.json"))).toBe(false);
});

async function thirdPractice(afterExpiry = false) {
  const { requests, send } = confirmationTransport(3);
  const { POST } = await import("@/app/api/photon/webhook/route");
  const { notifyPracticeSuccess } = await import("@/lib/adapters/practice-confirmation");
  const sim = await import("@/lib/autonomy/practice-submit");
  const run = vi.spyOn(sim, "simulateOnce").mockClear().mockResolvedValue(true);
  const second = successfulPractice(["retired-prompt"]);
  const claim = {
    ...practiceReceipt(),
    resultHash: createHash("sha256").update(fs.readFileSync(file("practice-result-2.json"))).digest("hex"),
  };
  fs.writeFileSync(file(confirmationClaim), JSON.stringify(claim));
  const confirmed = { ...claim, providerId: confirmationId, at: Date.now() + 100 };
  fs.writeFileSync(file(confirmationResult), JSON.stringify(confirmed));
  const start = (afterExpiry ? second.expires : confirmed.at) + 1000;
  vi.setSystemTime(start + 1000);
  const gate = { ...second, parent: thirdParent, start, expires: start + 1_200_000 };
  fs.writeFileSync(file("practice-gate-3.json"), JSON.stringify(gate));
  const reaction = (patch: Record<string, unknown> = {}) =>
    event({ id: "third-like", parentMessageId: gate.parent, content: like, ...patch });
  const deliver = (patch = {}, hook = "third-hook") => POST(signed(reaction(patch), hook));
  return { gate, confirmed, run, send, requests, reaction, deliver, notifyPracticeSuccess };
}

it.skipIf(!fs.existsSync(browserPath))(
  "confirms the third signed reaction from the same request after one offline Chromium attempt",
  async () => {
    const { run, send, deliver, notifyPracticeSuccess } = await thirdPractice(true);
    run.mockRestore();
    const sim = await import("@/lib/autonomy/practice-submit");
    const offline = vi.spyOn(sim, "simulateOnce");
    fs.writeFileSync(
      file("shape.json"),
      JSON.stringify({ types: ["text", "email", "tel", "textarea", "checkbox"] }),
    );
    await Promise.all([deliver(), deliver(), deliver()]);
    expect(offline).toHaveBeenCalledExactlyOnceWith("0100");
    expect(send).toHaveBeenCalledOnce();
    const result = fs.readFileSync(file("practice-result-3.json"), "utf8");
    expect(JSON.parse(result).count).toBe(1);
    expect(stored("practice-confirmation-3.json")).toMatchObject({
      ...practiceReceipt("third-like", thirdParent, "third-hook"),
      source: "webhook",
      resultHash: createHash("sha256").update(result).digest("hex"),
      providerId: thirdConfirmationId,
    });
    await notifyPracticeSuccess();
    expect(send).toHaveBeenCalledOnce();
  },
  30000,
);

it.each([false, true])("runs a separately signed third practice once (second window expired %s)", async (expired) => {
  const { run, send, requests, deliver, reaction, notifyPracticeSuccess } = await thirdPractice(expired);
  const prior = fs.readdirSync(file("")).map((name) =>
    [name, fs.readFileSync(file(name), "utf8")] as const,
  );
  expect(await consumeRehearsal(reaction(), apply)).toBe(true);
  expect(run).not.toHaveBeenCalled();
  const responses = await Promise.all([deliver(), deliver()]);
  expect(responses.map((r) => r.status)).toEqual([200, 200]);
  expect(send).toHaveBeenCalledOnce();
  await deliver();
  await deliver({ id: "third-duplicate" }, "third-duplicate-hook");
  for (const content of [like, { type: "text", text: "yes" }]) {
    const id = "confirmation-reply-" + content.type;
    await deliver({ parentMessageId: thirdConfirmationId, id, content }, "hook-" + id);
  }
  await notifyPracticeSuccess();
  const receipt = practiceReceipt("third-like", thirdParent, "third-hook");
  expect(run).toHaveBeenCalledExactlyOnceWith("0100");
  expect(send).toHaveBeenCalledOnce();
  expect(requests).toMatchObject([{
    key: "practice-confirmation-" + receipt.questionHash,
    claimed: true,
    count: 1,
  }]);
  expect(stored("practice-claim-3.json")).toEqual(receipt);
  expect(stored("practice-result-3.json")).toEqual({ ...receipt, count: 1 });
  expect(stored("practice-confirmation-claim-3.json")).toMatchObject(receipt);
  expect(stored("practice-confirmation-3.json")).toMatchObject({
    ...receipt, providerId: thirdConfirmationId,
  });
  for (const [name, raw] of prior) expect(fs.readFileSync(file(name), "utf8")).toBe(raw);
  expect(read().messages).toEqual([]);
});

it.each([
  "missing confirmation", "missing confirmation claim", "failed second result", "changed result",
  "altered confirmation", "altered confirmation claim", "missing second claim",
  "original parent", "retired parent", "first prompt", "second prompt", "second confirmation",
  "same start", "too long", "expired", "stale", "before activation", "wrong target",
  "wrong correction", "wrong owner", "replayed reaction", "replayed webhook",
])("rejects an ineligible third practice on %s", async (mode) => {
  const { gate, confirmed, deliver, run, send } = await thirdPractice();
  const patch = (name: string, fields: object) =>
    fs.writeFileSync(file(name), JSON.stringify({ ...stored(name), ...fields }));
  const bad = "f".repeat(64);
  if (mode === "missing confirmation") fs.unlinkSync(file(confirmationResult));
  if (mode === "missing confirmation claim") fs.unlinkSync(file(confirmationClaim));
  if (mode === "missing second claim") fs.unlinkSync(file("practice-claim-2.json"));
  if (mode === "failed second result") patch("practice-result-2.json", { count: 0 });
  if (mode === "changed result") fs.appendFileSync(file("practice-result-2.json"), " ");
  if (mode === "altered confirmation") patch(confirmationResult, { resultHash: bad });
  if (mode === "altered confirmation claim") patch(confirmationClaim, { webhookHash: bad });
  if (mode === "original parent") gate.parent = parent;
  if (mode === "retired parent") gate.parent = "retired-prompt";
  if (mode === "first prompt") gate.parent = "test-practice";
  if (mode === "second prompt") gate.parent = nextParent;
  if (mode === "second confirmation") gate.parent = confirmationId;
  if (mode === "same start") {
    gate.start = confirmed.at;
    gate.expires = gate.start + 1_200_000;
  }
  if (mode === "too long") gate.expires++;
  if (mode === "expired") vi.setSystemTime(gate.expires);
  if (mode === "wrong target") gate.targetHash = bad;
  if (mode === "wrong correction") gate.messageHash = bad;
  if (mode === "wrong owner") gate.owner = bad;
  fs.writeFileSync(file("practice-gate-3.json"), JSON.stringify(gate));
  if (mode === "stale") vi.setSystemTime(gate.start + 400_000);
  const input = mode === "stale" ? { createdAt: at(-300001), timestamps: undefined }
    : mode === "before activation" ? { createdAt: at(-1001) }
    : mode === "replayed reaction" ? { id: "new-like" } : {};
  expect((await deliver(input, mode === "replayed webhook" ? "practice-hook" : "third-hook")).status).toBe(200);
  expect(run).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(fs.existsSync(file("practice-claim-3.json"))).toBe(false);
  expect(read().messages).toEqual([]);
});

it("requires a new native like on the exact third question", async () => {
  const { deliver, run, send } = await thirdPractice();
  for (const patch of [
    { parentMessageId: nextParent },
    { parentMessageId: confirmationId },
    { content: { type: "text", text: "yes" } },
    { content: { ...like, action: "remove" } },
    { content: { ...like, reaction: "love" } },
    { sentBy: { id: "other", kind: "human" } },
  ]) expect((await deliver(patch)).status).toBe(200);
  expect(run).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(fs.existsSync(file("practice-claim-3.json"))).toBe(false);
  expect(read().messages).toEqual([]);
});

it("does not retry an uncertain third confirmation on redelivery or catch-up", async () => {
  const { deliver, run, send, notifyPracticeSuccess } = await thirdPractice();
  send.mockRejectedValue(new DOMException("Delivery unknown", "TimeoutError"));
  await deliver();
  await deliver();
  await notifyPracticeSuccess();
  expect(run).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(stored("practice-result-3.json").count).toBe(1);
  expect(fs.existsSync(file("practice-confirmation-claim-3.json"))).toBe(true);
  expect(fs.existsSync(file("practice-confirmation-3.json"))).toBe(false);
});

it("never catches up a third result without a fresh signed invocation", async () => {
  const { notifyPracticeSuccess, run, send } = await thirdPractice();
  const receipt = practiceReceipt("third-like", thirdParent, "third-hook");
  fs.writeFileSync(file("practice-claim-3.json"), JSON.stringify(receipt));
  fs.writeFileSync(file("practice-result-3.json"), JSON.stringify({ ...receipt, count: 1 }));
  await Promise.all([notifyPracticeSuccess(), notifyPracticeSuccess(Symbol())]);
  expect(run).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();
  expect(fs.existsSync(file("practice-confirmation-claim-3.json"))).toBe(false);
  expect(fs.existsSync(file("practice-confirmation-3.json"))).toBe(false);
});
