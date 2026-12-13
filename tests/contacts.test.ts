import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { recordPhotonInbound } from "@/lib/adapters/photon";
import { root, save, type Context } from "@/lib/autonomy/state";
import { config } from "@/lib/config";
import { changeMailbox } from "@/lib/mailbox/state";
import {
  handleContactLike,
  handleContactText,
  pendingContactParent,
} from "@/lib/personal/contacts";
import { now, read, update, type Message } from "@/lib/store";

const sam = "sam@contacts.example";
const body = "I am running late.";
const draft = "Email Sam saying " + body;
const confirmation = "Should I send this to Sam?";
const pin = {
  spaceId: "test-space",
  senderId: "test-line",
  personId: "test-person",
};
const network = vi.fn<typeof fetch>();

beforeEach(() => {
  const { dataDir, primitive, photon } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-contacts-"));
  vi.stubGlobal(
    "fetch",
    network.mockReset().mockImplementation(async () =>
      Response.json({
        success: true,
        data: { id: randomUUID(), delivery_status: "delivered" },
      }),
    ),
  );
  vi.stubEnv(
    "KUEBIKO_CONTACTS",
    JSON.stringify({ Sam: sam, Pat: "pat@contacts.example" }),
  );
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("PRIMITIVE_MOCK", "0");
  vi.stubEnv("PHOTON_MOCK", "0");
  config.dataDir = dir;
  config.primitive = {
    apiKey: randomUUID(),
    webhookSecret: randomUUID(),
    mock: false,
    from: "sender@synthetic-test.primitive.email",
    notifyTo: "unused@other.example",
  };
  config.photon = {
    apiKey: randomUUID(),
    webhookSecret: randomUUID(),
    mock: false,
    projectId: "test-project",
    spaceId: pin.spaceId,
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, primitive, photon });
    fs.rmSync(dir, { recursive: true, force: true });
  };
});

function inbound(
  text: string,
  sentAt = now(),
  parentMessageId?: string,
): Context {
  const photonId = randomUUID();
  expect(
    recordPhotonInbound({
      type: "message.received",
      data: {
        projectId: config.photon.projectId,
        object: {
          id: photonId,
          createdAt: sentAt,
          parentMessageId,
          platform: "imessage",
          space: { id: pin.spaceId, kind: "direct" },
          receivedBy: { id: pin.senderId },
          sentBy: { kind: "human", id: pin.personId },
          content: { type: "text", text },
        },
      },
    }),
  ).toBe(text);
  return { by: "photon", sentAt, photonId, parentMessageId };
}

const phone = (text: string, sentAt = now()) =>
  handleContactText(text, inbound(text, sentAt));

function storedDraft(): { code: string; body: string } | undefined {
  const file = path.join(config.dataDir, "contact-email.json");
  if (fs.existsSync(file))
    return JSON.parse(fs.readFileSync(file, "utf8")).draft;
}

function accepted(text: string, replyTo?: string) {
  const providerId = randomUUID();
  update((db) =>
    db.messages.push({
      channel: "photon",
      direction: "out",
      id: "reply-" + randomUUID(),
      at: now(),
      mocked: false,
      providerId,
      replyTo,
      text,
    }),
  );
  return providerId;
}

async function preview(request = draft, expectedBody = body) {
  const source = inbound(request);
  const text = await handleContactText(request, source);
  expect(text).toContain(sam);
  expect(text).toContain(expectedBody);
  expect(text).toContain(confirmation);
  const code = storedDraft()!.code;
  expect(code).toMatch(/^[0-9a-f]{6}$/i);
  expect(text).not.toContain(code);
  expect(text).not.toMatch(
    /send to Sam |reply (?:with |yes|no)|cancel contact email|(?:^|\n)\d+[.)] /i,
  );
  vi.setSystemTime(Date.now() + 500);
  const providerId = accepted(text!, source.photonId);
  vi.setSystemTime(Date.now() + 1000);
  return { text: text!, command: "send to Sam " + code, providerId, source };
}

it("previews the exact message and submits it once across concurrent and repeated confirmations", async () => {
  expect(await phone("my contacts")).toMatch(/Sam/i);
  const { text, command } = await preview();
  expect(network).not.toHaveBeenCalled();
  await Promise.all([phone(command), phone(command)]);
  await phone(command);
  expect(network).toHaveBeenCalledTimes(1);
  const [url, init] = network.mock.calls[0];
  expect(url).toBe("https://api.primitive.dev/v1/send-mail");
  expect(init?.method).toBe("POST");
  expect(new Headers(init?.headers).get("Idempotency-Key")).toBeTruthy();
  const sent = JSON.parse(String(init?.body));
  expect(sent).toMatchObject({
    from: config.primitive.from,
    to: sam,
    body_text: body,
  });
  expect(sent.subject).toBeTruthy();
  expect(text).toContain(sent.subject);
  expect(init?.redirect).toBe("error");
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  expect(sent.wait).toBe(true);
  expect(fs.existsSync(path.join(config.dataDir, "mailbox.json"))).toBe(false);
  const state = path.join(config.dataDir, "contact-email.json");
  expect(fs.statSync(state).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(state, "utf8")).not.toContain(body);
  for (const key of ["cc", "bcc", "body_html", "attachments"])
    expect(sent).not.toHaveProperty(key);
});

it("leaves the existing inbox and other approval flows alone with a draft pending", async () => {
  await preview();
  for (const text of [
    "email my booking confirmation",
    "send email",
    "email status",
    "what's in my inbox?",
    "draft an email saying Hello",
    "yes",
    "no",
    "help",
    "Book an appointment",
  ])
    expect(await phone(text)).toBeUndefined();
  expect(network).not.toHaveBeenCalled();
});

it("never treats raw addresses, unknown aliases or malformed operator data as trusted contacts", async () => {
  for (const target of [
    sam,
    "unknown",
    "Sam, Pat",
    "Sam <other@example.test>",
  ]) {
    expect((await phone("Email " + target + " saying Hi")) ?? "").not.toMatch(
      /should I send|send to .+ [0-9a-f]{6}\b/i,
    );
    expect(storedDraft()).toBeUndefined();
  }
  for (const configValue of [
    undefined,
    "{",
    "[]",
    "{}",
    '{"Sam":"first@example.test","Sam":"second@example.test"}',
    JSON.stringify({ Sam: sam, sam: "other@contacts.example" }),
    JSON.stringify({ Sam: sam + ",other@test.example" }),
    JSON.stringify({ Sam: sam + "\r\nBcc: other@test.example" }),
  ]) {
    vi.stubEnv("KUEBIKO_CONTACTS", configValue);
    expect((await phone(draft)) ?? "").not.toContain(confirmation);
    expect(storedDraft()).toBeUndefined();
  }
  expect(network).not.toHaveBeenCalled();
});

it.each([
  "web",
  "no timestamp",
  "invalid timestamp",
  "future",
  "early",
  "wrong alias",
  "wrong code",
  "qualified",
])("rejects a %s confirmation", async (kind) => {
  const { command } = await preview();
  let reply = command;
  if (kind === "wrong alias") reply = command.replace(/Sam/i, "Pat");
  if (kind === "wrong code")
    reply = command.slice(0, -1) + (command.endsWith("0") ? "1" : "0");
  if (kind === "qualified") reply += " but wait";
  const delta = kind === "future" ? 60_000 : kind === "early" ? -10_000 : 0;
  const context = inbound(reply, new Date(Date.now() + delta).toISOString());
  if (kind === "web") context.by = "web";
  if (kind === "no timestamp") delete context.sentAt;
  if (kind === "invalid timestamp") context.sentAt = "invalid";
  await handleContactText(reply, context);
  expect(network).not.toHaveBeenCalled();
});

it.each([
  "phone",
  "space",
  "line",
  "mock phone",
  "unpaired",
  "recipient",
  "sender",
  "mode",
  "expiry",
] as const)("refuses a draft after a state change (%s)", async (change) => {
  const { command } = await preview();
  if (change === "expiry") vi.setSystemTime(Date.now() + 300_000);
  const context = inbound(command);
  if (change === "phone")
    update((db) => {
      db.photonSpace!.personId = "different-person";
    });
  if (change === "unpaired")
    update((db) => {
      delete db.photonSpace;
    });
  if (change === "space") config.photon.spaceId = "another-space";
  if (change === "line") vi.stubEnv("PHOTON_SENDER_ID", "another-line");
  if (change === "mock phone") config.photon.mock = true;
  if (change === "recipient")
    vi.stubEnv(
      "KUEBIKO_CONTACTS",
      JSON.stringify({ Sam: "other@contacts.example" }),
    );
  if (change === "sender")
    config.primitive.from = "other@synthetic-test.primitive.email";
  if (change === "mode") config.primitive.mock = true;
  await handleContactText(command, context);
  expect(network).not.toHaveBeenCalled();
});

it("discards a cancelled draft and keeps its code from confirming the next one", async () => {
  const old = await preview();
  await phone("cancel contact email");
  vi.setSystemTime(Date.now() + 1000);
  const next = await preview();
  expect(next.command).not.toBe(old.command);
  await phone(old.command);
  expect(network).not.toHaveBeenCalled();
});

it("does not retry an ambiguous timeout or disclose the transport error", async () => {
  const { command } = await preview();
  network.mockRejectedValueOnce(
    new DOMException("private transport detail", "TimeoutError"),
  );
  const reply = await phone(command);
  expect(reply).toBeTruthy();
  expect(reply).not.toContain("private transport detail");
  await phone(command);
  expect((await phone(draft)) ?? "").not.toContain(confirmation);
  expect(storedDraft()).toBeUndefined();
  expect(network).toHaveBeenCalledTimes(1);
});

it("does not expose contacts to another channel or let a stale cancellation erase a newer draft", async () => {
  for (const text of ["my contacts", draft]) {
    const reply = await handleContactText(text, {
      by: "web",
      sentAt: new Date().toISOString(),
    });
    expect(reply ?? "").not.toMatch(/Sam|contacts\.example/i);
  }
  const { command } = await preview();
  await phone(
    "cancel contact email",
    new Date(Date.now() - 2000).toISOString(),
  );
  await phone("Email Pat saying Replace the text");
  expect(await phone(command)).toMatch(/confirmed delivery|delivered/i);
  expect(network).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(network.mock.calls[0][1]?.body))).toMatchObject({
    to: sam,
    body_text: body,
  });
});

it.each(["wait_timeout", "bounced", "queued", "unknown"])(
  "never claims delivery or retries when the result is %s",
  async (status) => {
    const { command } = await preview();
    network.mockResolvedValueOnce(
      Response.json({
        success: true,
        data: { id: randomUUID(), delivery_status: status },
      }),
    );
    const result = await phone(command);
    expect(result).toBeTruthy();
    expect(result).not.toContain("Primitive confirmed delivery");
    await phone(command);
    expect(network).toHaveBeenCalledTimes(1);
  },
);

it("does not send with unreadable draft state or a busy writer", async () => {
  const { command } = await preview();
  const file = path.join(config.dataDir, "contact-email.json");
  fs.mkdirSync(file + ".lock");
  await phone(command);
  fs.rmdirSync(file + ".lock");
  fs.writeFileSync(file, "invalid");
  await phone(command);
  expect(network).not.toHaveBeenCalled();
});

function expectSingleSend(expectedBody = body) {
  expect(network).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(network.mock.calls[0][1]?.body))).toMatchObject({
    to: sam,
    body_text: expectedBody,
    from: config.primitive.from,
  });
  expect(storedDraft()).toBeUndefined();
}

it.each(["my contacts", draft])(
  "does not disclose contacts or draft from a fabricated request (%s)",
  async (request) => {
    const ctx = inbound("A different question");
    const reply = await handleContactText(request, ctx);
    expect(reply ?? "").not.toMatch(/\bSam\b|contacts\.example/i);
    expect(storedDraft()).toBeUndefined();
    expect(network).not.toHaveBeenCalled();
  },
);

it.each([
  ["Please email Sam: I am running late.", body],
  ["Would you email Sam and say Are you free?", "Are you free?"],
  [
    "Can you send an email to Sam saying I am running late?",
    "I am running late",
  ],
  ['Email Sam saying "I am running late."', body],
  ["Can you send an email to Sam saying “Are you free?”?", "Are you free?"],
])("previews the literal message from %s", async (request, expected) => {
  const { providerId } = await preview(request, expected);
  expect(network).not.toHaveBeenCalled();
  await handleContactText("yes", inbound("yes", now(), providerId));
  expectSingleSend(expected);
});

it.each([
  "yes",
  "yep",
  "sure",
  "go ahead",
  "send it",
  "sounds good",
  "yes, please send it",
  "please do",
  "yeah, go ahead",
  "ok!",
])("accepts an immediate %s only once on the exact preview", async (reply) => {
  const { providerId } = await preview();
  expect(pendingContactParent(read())?.providerId).toBe(providerId);
  const ctx = inbound(reply);
  await Promise.all([
    handleContactText(reply, ctx),
    handleContactText(reply, ctx),
  ]);
  await phone(reply);
  expectSingleSend();
  expect(pendingContactParent(read())).toBeUndefined();
});

it.each([
  "no",
  "no thanks",
  "never mind",
  "don’t send it",
  "cancel",
  "hold off",
  "please don't",
  "no, thank you",
])("discards the draft on %s without sending it later", async (reply) => {
  const { command } = await preview();
  await phone(reply);
  expect(storedDraft()).toBeUndefined();
  await phone("yes");
  await phone(command);
  expect(network).not.toHaveBeenCalled();
});

it.each([
  "yes, but wait",
  "only if Sam agrees",
  "send it tomorrow",
  "sure, if possible",
  "go ahead and change the text",
  "yes or no",
  "maybe",
  "yes?",
  "👍",
  "no, wait, yes",
  "send it to Pat",
])(
  "does not turn an ambiguous or qualified reply into approval (%s)",
  async (reply) => {
    await preview();
    await phone(reply);
    expect(network).not.toHaveBeenCalled();
  },
);

it.each(["yes", "no", "send it", "cancel"])(
  "leaves %s to the owner of a newer conversation",
  async (reply) => {
    await preview();
    const source = inbound("Check my calendar");
    accepted("Should I show tomorrow's appointments?", source.photonId);
    expect(await phone(reply)).toBeUndefined();
    expect(network).not.toHaveBeenCalled();
  },
);

it.each([
  "unaccepted",
  "failed",
  "mocked",
  "changed text",
  "wrong source",
  "changed source",
  "reworded source",
  "ambiguous parent",
  "missing preview",
  "different thread",
  "before preview",
  "expired",
  "unrecorded",
  "stale question",
])(
  "blocks a bare affirmative when evidence is invalid (%s)",
  async (change) => {
    const { providerId } = await preview();
    update((db) => {
      const [source, parent] = db.messages;
      if (change === "unaccepted") delete parent.providerId;
      if (change === "failed") parent.failed = true;
      if (change === "mocked") parent.mocked = true;
      if (change === "changed text")
        parent.text = parent.text.replace(body, "Different body");
      if (change === "wrong source") parent.replyTo = randomUUID();
      if (change === "changed source")
        source.photonOrigin!.personId = "another-person";
      if (change === "reworded source")
        source.text = "Please email Sam: " + body;
      if (change === "ambiguous parent")
        db.messages.splice(1, 0, { ...parent, id: randomUUID() });
      if (change === "missing preview") db.messages.pop();
    });
    if (change === "expired") vi.setSystemTime(Date.now() + 300_000);
    // After draft creation but before the mock provider accepted the preview.
    const sentAt =
      change === "before preview"
        ? new Date(Date.now() - 1200).toISOString()
        : now();
    const ctx = inbound(
      "yes",
      sentAt,
      change === "different thread" ? "other-thread" : providerId,
    );
    if (change === "unrecorded") ctx.photonId = randomUUID();
    if (change === "stale question") inbound("What time is it?");
    await handleContactText("yes", ctx);
    expect(network).not.toHaveBeenCalled();
  },
);

// Recreate only the already authenticated record persisted by acceptTapback.
function like(
  parentMessageId: string,
  reactionSource: "webhook" | "poll" = "webhook",
) {
  const sentAt = now();
  const photonId = randomUUID();
  const reaction: Message = {
    id: photonId,
    at: sentAt,
    channel: "photon",
    direction: "in",
    text: "👍",
    privateKind: "reaction",
    reactionTo: parentMessageId,
    reactionSource,
    photonOrigin: { ...pin, sentAt, projectId: config.photon.projectId },
  };
  update((db) => db.messages.push(reaction));
  return { by: "photon", photonId, sentAt, parentMessageId };
}

it.each(["webhook", "poll"] as const)(
  "consumes one verified %s like on the exact preview",
  async (source) => {
    const { providerId } = await preview();
    expect(pendingContactParent(read())?.providerId).toBe(providerId);
    const ctx = like(providerId, source);
    await Promise.all([
      handleContactLike(providerId, ctx),
      handleContactLike(providerId, ctx),
    ]);
    await handleContactLike(providerId, like(providerId, source));
    await phone("yes");
    expectSingleSend();
  },
);

it.each([
  "disabled",
  "missing proof",
  "typed emoji",
  "missing source",
  "different sender",
  "wrong parent",
  "changed origin",
  "changed prompt",
  "wrong person",
  "expired",
])("rejects invalid native approval (%s)", async (change) => {
  const { providerId } = await preview();
  if (change === "expired") vi.setSystemTime(Date.now() + 300_000);
  if (change === "disabled") vi.stubEnv("KUEBIKO_RICH_MESSAGES", "0");
  const ctx =
    change === "typed emoji"
      ? inbound("👍", now(), providerId)
      : like(providerId);
  update((db) => {
    const reaction = db.messages.at(-1)!;
    if (change === "missing proof") db.messages.pop();
    if (change === "missing source") delete reaction.reactionSource;
    if (change === "different sender")
      reaction.photonOrigin!.senderId = "another-line";
    if (change === "wrong person")
      reaction.photonOrigin!.personId = "another-person";
    if (change === "wrong parent") reaction.reactionTo = "other-message";
    if (change === "changed origin")
      reaction.photonOrigin!.sentAt = new Date(Date.now() - 500).toISOString();
    if (change === "changed prompt")
      db.messages[1].text = "Send another email?";
  });
  await handleContactLike(providerId, ctx);
  expect(network).not.toHaveBeenCalled();
});

function competingTask(kind: string) {
  if (kind === "calendar")
    update((db) =>
      Object.assign(db, { calReservations: { draft: { when: Date.now() } } }),
    );
  if (kind === "web") {
    const id = "web_012345abcdef";
    save(root(), "current.json", { id, by: "photon", started: Date.now() });
    save(path.join(root(), id), "status.json", {
      status: "needs_input",
      question: randomUUID(),
      detail: "Enter your name?",
      events: 1,
      at: Date.now(),
    });
  }
  if (kind === "clinic")
    update((db) => {
      db.runs.push({
        id: "clinic-run",
        userId: "me",
        status: "waiting_approval",
        choreId: "book",
        steps: [],
        startedAt: now(),
      });
    });
  if (kind === "self-test")
    changeMailbox((box) => {
      box.draft = {
        id: randomUUID(),
        mode: "primitive",
        address: config.primitive.from,
        channel: "photon",
        subject: "Test note",
        body: "For the test inbox",
        createdAt: Date.now(),
      };
    });
}

it.each([
  ["web", "yes"],
  ["clinic", "yes"],
  ["self-test", "yes"],
  ["calendar", "yes"],
  ["web", "like"],
  ["clinic", "like"],
  ["self-test", "like"],
  ["calendar", "like"],
])(
  "blocks contact approval during an active %s task via %s",
  async (kind, method) => {
    const { providerId } = await preview();
    competingTask(kind);
    expect(pendingContactParent(read())).toBeUndefined();
    if (method === "like")
      await handleContactLike(providerId, like(providerId));
    else await phone("yes");
    expect(network).not.toHaveBeenCalled();
  },
);

it("does not offer the configured self-test address as a contact", async () => {
  vi.stubEnv(
    "KUEBIKO_CONTACTS",
    JSON.stringify({ Sam: config.primitive.from.toUpperCase() }),
  );
  expect(await phone(draft)).not.toContain(confirmation);
  expect(storedDraft()).toBeUndefined();
  expect(network).not.toHaveBeenCalled();
});

it("does not consume or mutate a draft while polling for a native like", async () => {
  const { providerId } = await preview();
  const before = fs
    .readdirSync(config.dataDir)
    .sort()
    .map((name) => fs.readFileSync(path.join(config.dataDir, name), "utf8"));
  for (let i = 0; i < 3; i++)
    expect(pendingContactParent(read())?.providerId).toBe(providerId);
  expect(
    fs
      .readdirSync(config.dataDir)
      .sort()
      .map((name) => fs.readFileSync(path.join(config.dataDir, name), "utf8")),
  ).toEqual(before);
  expect(network).not.toHaveBeenCalled();
});

it("does not replay a timeout through a second approval path", async () => {
  const { providerId, command } = await preview();
  network.mockRejectedValueOnce(new DOMException("private", "TimeoutError"));
  await handleContactLike(providerId, like(providerId));
  await phone(command);
  await phone("sure");
  await phone(draft);
  expectSingleSend();
});

it.each([
  "Actually, no thanks.",
  "On second thought, don't send it.",
  "I’ve changed my mind.",
  "Wait, don't send it.",
  "Not now",
  "Let's not.",
  "Scratch that",
])(
  "withdraws the proposal on %s and cannot revive it with a later like",
  async (text) => {
    const { providerId } = await preview();
    expect(await phone(text)).toMatch(/discard/i);
    expect(storedDraft()).toBeUndefined();
    expect(pendingContactParent(read())).toBeUndefined();
    await handleContactLike(providerId, like(providerId));
    await phone("yes");
    expect(network).not.toHaveBeenCalled();
  },
);

it("honors a change of mind that reached the ledger before an older yes was handled", async () => {
  await preview();
  const approval = inbound("yes");
  vi.setSystemTime(Date.now() + 200);
  const refusal = inbound("Actually, no.");
  await handleContactText("yes", approval);
  expect(await handleContactText("Actually, no.", refusal)).toMatch(/discard/i);
  await handleContactText("yes", approval);
  expect(storedDraft()).toBeUndefined();
  expect(network).not.toHaveBeenCalled();
});

it("does not apply an old approval to a new proposal after a change of mind", async () => {
  const first = await preview();
  await phone("I changed my mind");
  vi.setSystemTime(Date.now() + 500);
  const next = await preview(
    "Email Sam saying I'll be early.",
    "I'll be early.",
  );
  expect(next.providerId).not.toBe(first.providerId);
  await handleContactText("yes", inbound("yes", now(), first.providerId));
  expect(storedDraft()?.body).toBe("I'll be early.");
  expect(network).not.toHaveBeenCalled();
});

it.each(["text", "like", "code"])(
  "stays closed after an intervening question and expiry (%s)",
  async (method) => {
    const { providerId, command } = await preview();
    const other = inbound("Check my calendar");
    accepted("Should I show tomorrow's appointments?", other.photonId);
    expect(pendingContactParent(read())).toBeUndefined();
    vi.setSystemTime(Date.now() + 300_000);
    if (method === "like")
      await handleContactLike(providerId, like(providerId));
    else if (method === "text")
      await handleContactText("yes", inbound("yes", now(), providerId));
    else await phone(command);
    expect(pendingContactParent(read())).toBeUndefined();
    expect(network).not.toHaveBeenCalled();
  },
);

it.each(["text", "like"])(
  "rejects replay of %s approval when the competing decision has since closed",
  async (method) => {
    const { providerId } = await preview();
    competingTask("self-test");
    const ctx =
      method === "like" ? like(providerId) : inbound("yes", now(), providerId);
    const approve = () =>
      method === "like"
        ? handleContactLike(providerId, ctx)
        : handleContactText("yes", ctx);
    await approve();
    changeMailbox((box) => {
      delete box.draft;
    });
    await approve();
    expect(storedDraft()).toBeUndefined();
    expect(network).not.toHaveBeenCalled();
  },
);
