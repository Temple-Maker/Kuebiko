import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import { handleContactText } from "@/lib/personal/contacts";
import { update } from "@/lib/store";

const sam = "sam@contacts.example";
const body = "I am running late.";
const draft = "Email Sam saying " + body;
const confirmation = /send to Sam [0-9a-f]{6}\b/i;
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
  vi.stubEnv("PHOTON_SENDER_ID", "test-line");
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
    spaceId: "test-space",
  };
  update((db) => {
    db.photonSpace = {
      spaceId: "test-space",
      senderId: "test-line",
      personId: "test-person",
    };
  });
  vi.useFakeTimers({ toFake: ["Date"] });
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, primitive, photon });
    fs.rmSync(dir, { recursive: true, force: true });
  };
});

const phone = (text: string, sentAt = new Date().toISOString()) =>
  handleContactText(text, { by: "photon", sentAt });

async function preview() {
  const text = await phone(draft);
  expect(text).toContain(sam);
  expect(text).toContain(body);
  expect(text).toMatch(confirmation);
  vi.setSystemTime(Date.now() + 1000);
  return { text: text!, command: text!.match(confirmation)![0] };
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
      /send to .+ [0-9a-f]{6}\b/i,
    );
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
    expect((await phone(draft)) ?? "").not.toMatch(confirmation);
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
  const context: { by: string; sentAt?: string } = {
    by: "photon",
    sentAt: new Date().toISOString(),
  };
  let reply = command;
  if (kind === "web") context.by = "web";
  if (kind === "no timestamp") delete context.sentAt;
  if (kind === "invalid timestamp") context.sentAt = "invalid";
  if (kind === "future")
    context.sentAt = new Date(Date.now() + 60_000).toISOString();
  if (kind === "early")
    context.sentAt = new Date(Date.now() - 10_000).toISOString();
  if (kind === "wrong alias") reply = command.replace(/Sam/i, "Pat");
  if (kind === "wrong code")
    reply = command.slice(0, -1) + (command.endsWith("0") ? "1" : "0");
  if (kind === "qualified") reply += " but wait";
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
  if (change === "expiry") vi.setSystemTime(Date.now() + 300_000);
  await phone(command);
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
  expect((await phone(draft)) ?? "").not.toMatch(confirmation);
  expect(network).toHaveBeenCalledTimes(1);
});

it("does not expose contacts to another channel or let a stale cancellation erase a newer draft", async () => {
  for (const text of ["my contacts", draft]) {
    const reply = await handleContactText(text, {
      by: "web",
      sentAt: new Date().toISOString(),
    });
    expect(reply).not.toMatch(/Sam|contacts\.example/i);
  }
  const { command } = await preview();
  await phone(
    "cancel contact email",
    new Date(Date.now() - 2000).toISOString(),
  );
  await phone("Email Pat saying Replace the text");
  expect(await phone(command)).toContain("confirmed delivery");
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
