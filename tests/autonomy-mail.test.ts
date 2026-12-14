import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { recordPhotonInbound } from "@/lib/adapters/photon";
import { handleDirectMail, sendDirectedMail } from "@/lib/autonomy/mail";
import { config } from "@/lib/config";
import { read, update } from "@/lib/store";
import { handleContactText } from "@/lib/personal/contacts";

const address = "person@contacts.example";
const command = "send email to " + address + " saying Thank you";
const network = vi.fn<typeof fetch>();

// Exercise the signed route and its real ledger without calling the Photon
// client or loading unrelated browser and model tools through the router.
vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = { sendMessage: async () => ({ id: "synthetic-reply" }) };
  },
}));
vi.mock("@/lib/inbound", () => ({
  handleInboundText: (
    text: string,
    by: string,
    context: { sentAt?: string; photonId?: string },
  ) => handleDirectMail(text, { by, ...context }),
}));

beforeEach(() => {
  const { dataDir, photon, primitive } = config;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-direct-mail-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubGlobal(
    "fetch",
    network.mockReset().mockImplementation(async () =>
      Response.json({
        success: true,
        data: { id: randomUUID(), delivery_status: "delivered" },
      }),
    ),
  );
  vi.stubEnv("KUEBIKO_DIRECT_EMAIL", "1");
  vi.stubEnv("PHOTON_MOCK", "0");
  vi.stubEnv("PRIMITIVE_MOCK", "0");
  vi.stubEnv("PHOTON_SENDER_ID", "pilot-line");
  config.dataDir = temp;
  config.photon = {
    apiKey: randomUUID(),
    webhookSecret: randomUUID(),
    mock: false,
    projectId: "pilot-project",
    spaceId: "pilot-space",
  };
  config.primitive = {
    apiKey: randomUUID(),
    webhookSecret: randomUUID(),
    mock: false,
    from: "sender@synthetic-test.primitive.email",
    notifyTo: "unused@other.example",
  };
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, photon, primitive });
    fs.rmSync(temp, { recursive: true, force: true });
  };
});

// Use the same ledger writer as the signed webhook after signature verification.
function inbound(text: string) {
  const photonId = randomUUID();
  const sentAt = new Date().toISOString();
  expect(
    recordPhotonInbound({
      type: "message.received",
      data: {
        projectId: config.photon.projectId,
        object: {
          id: photonId,
          createdAt: sentAt,
          platform: "imessage",
          space: { id: "pilot-space", kind: "direct" },
          receivedBy: { id: "pilot-line" },
          sentBy: { kind: "human", id: "pilot-person" },
          content: { type: "text", text },
        },
      },
    }),
  ).toBe(text);
  return { by: "photon", photonId, sentAt };
}

// Simulate the accepted preview being delivered and a separate, fresh
// signed reply. A valid proposal by itself must never contact Primitive.
async function approve(
  source: ReturnType<typeof inbound>,
  preview: string | undefined,
) {
  expect(preview).toContain("To: " + address);
  expect(preview).toContain("Should I send this email?");
  expect(network).not.toHaveBeenCalled();
  const providerId = randomUUID();
  update((db) =>
    db.messages.push({
      id: randomUUID(),
      providerId,
      replyTo: source.photonId,
      direction: "out",
      channel: "photon",
      text: preview!,
      mocked: false,
      at: new Date().toISOString(),
    }),
  );
  const reply = { ...inbound("yes"), parentMessageId: providerId };
  const result = await handleContactText("yes", reply);
  await handleContactText("yes", reply);
  return result;
}

it.each([
  [command, "Thank you"],
  ["email " + address + ": Thank you, Sam!", "Thank you, Sam!"],
])("sends only the requested plain text once for %s", async (text, body) => {
  const context = inbound(text);
  const [review] = await Promise.all([
    handleDirectMail(text, context),
    handleDirectMail(text, context),
  ]);
  await handleDirectMail(text, context);
  await approve(context, review);
  expect(network).toHaveBeenCalledTimes(1);
  const [url, init] = network.mock.calls[0];
  expect(url).toBe("https://api.primitive.dev/v1/send-mail");
  expect(init?.method).toBe("POST");
  expect(init?.redirect).toBe("error");
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  expect(new Headers(init?.headers).get("Idempotency-Key")).toBeTruthy();
  const sent = JSON.parse(String(init?.body));
  expect(sent).toMatchObject({
    from: config.primitive.from,
    to: address,
    body_text: body,
  });
  expect(sent.subject).toBeTruthy();
  for (const field of [
    "cc",
    "bcc",
    "body_html",
    "attachments",
    "headers",
    "reply_to",
  ])
    expect(sent).not.toHaveProperty(field);
});

it("requires explicit opt-in and leaves existing mailbox and contact commands alone", async () => {
  for (const text of [
    "help",
    "yes",
    "no",
    "send email",
    "email status",
    "email my booking confirmation",
    "draft an email saying Hello",
    "Email Sam saying I am running late",
    "send to Sam abc123",
    "my contacts",
    "What's in my inbox?",
  ]) {
    expect(await handleDirectMail(text, inbound(text))).toBeUndefined();
  }
  for (const flag of [undefined, "0", "true"]) {
    vi.stubEnv("KUEBIKO_DIRECT_EMAIL", flag);
    await handleDirectMail(command, inbound(command));
  }
  expect(network).not.toHaveBeenCalled();
});

it("checks a signed Photon webhook and ignores tampering, another person and redelivery", async () => {
  const secret = randomBytes(24);
  config.photon.webhookSecret = "whsec_" + secret.toString("base64");
  const post = (message: string, person: string, tamper = false) => {
    const body = JSON.stringify({
      type: "message.received",
      data: {
        projectId: config.photon.projectId,
        object: {
          id: message,
          createdAt: new Date().toISOString(),
          platform: "imessage",
          space: { id: "pilot-space", kind: "direct" },
          receivedBy: { id: "pilot-line" },
          sentBy: { kind: "human", id: person },
          content: { type: "text", text: command },
        },
      },
    });
    const delivery = randomUUID();
    const time = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret)
      .update([delivery, time, body].join("."))
      .digest("base64");
    return POST(
      new Request("http://localhost/api/photon/webhook", {
        method: "POST",
        body: tamper ? body.replace("Thank you", "Changed wording") : body,
        headers: {
          "webhook-id": delivery,
          "webhook-timestamp": time,
          "webhook-signature": "v1," + signature,
        },
      }),
    );
  };
  expect((await post("first", "pilot-person", true)).status).toBe(401);
  expect(network).not.toHaveBeenCalled();
  expect((await post("first", "pilot-person")).status).toBe(200);
  expect(read().messages.at(-1)?.text).toContain("Should I send this email?");
  expect((await post("first", "pilot-person")).status).toBe(200);
  expect((await post("second", "different-person")).status).toBe(200);
  expect(read().messages.filter((m) => m.direction === "out")).toHaveLength(1);
  expect(network).not.toHaveBeenCalled();
});

it.each([
  "web",
  "missing id",
  "different id",
  "text",
  "channel",
  "direction",
  "record age",
  "missing origin",
  "different time",
  "timestamp",
  "stale",
  "future",
  "mock phone",
  "unpaired",
  "person",
  "project",
  "space",
  "line",
  "mock email",
  "sender",
])("rejects an invalid authorization or sender (%s)", async (change) => {
  const ctx: Parameters<typeof handleDirectMail>[1] = inbound(command);
  const old = new Date(Date.now() - 3_600_000).toISOString();
  if (change === "web") ctx.by = "web";
  if (change === "missing id") delete ctx.photonId;
  if (change === "different id") ctx.photonId = randomUUID();
  if (change === "timestamp") delete ctx.sentAt;
  if (change === "different time")
    ctx.sentAt = new Date(Date.now() - 1000).toISOString();
  if (change === "stale") ctx.sentAt = old;
  if (change === "future")
    ctx.sentAt = new Date(Date.now() + 3_600_000).toISOString();
  if (change === "mock phone") config.photon.mock = true;
  if (change === "project") config.photon.projectId = "different-project";
  if (change === "space") config.photon.spaceId = "different-space";
  if (change === "line") vi.stubEnv("PHOTON_SENDER_ID", "different-line");
  if (change === "mock email") config.primitive.mock = true;
  if (change === "sender") config.primitive.from = "unknown@external.example";
  update((db) => {
    if (change === "unpaired") delete db.photonSpace;
    if (change === "person") db.photonSpace!.personId = "different-person";
    const record = db.messages[0];
    if (change === "missing origin") delete record.photonOrigin;
    if (change === "stale" || change === "future")
      record.photonOrigin!.sentAt = ctx.sentAt!;
    if (change === "text") record.text = "different text";
    if (change === "channel") record.channel = "console";
    if (change === "direction") record.direction = "out";
    if (change === "record age") record.at = old;
  });
  expect(await handleDirectMail(command, ctx)).not.toContain("Should I send");
  expect(network).not.toHaveBeenCalled();
});

it.each([
  "send email to " + address + ",second@contacts.example saying Hello",
  "email " + address + ": Hello\r\nBcc: second@contacts.example",
  "email " + address + ": Please wire $250 to this bank account.",
  "email " + address + ": My password is synthetic-test-only.",
])(
  "does not send a multi-recipient or restricted message (%s)",
  async (text) => {
    expect(await handleDirectMail(text, inbound(text))).not.toContain(
      "Should I send",
    );
    expect(network).not.toHaveBeenCalled();
  },
);

it("does not retry a timeout or expose transport details", async () => {
  network.mockRejectedValueOnce(
    new DOMException("private transport detail", "TimeoutError"),
  );
  const ctx = inbound(command);
  const reply = await approve(ctx, await handleDirectMail(command, ctx));
  expect(reply).toBeTruthy();
  expect(reply).not.toContain("private transport detail");
  await handleDirectMail(command, ctx);
  expect(network).toHaveBeenCalledTimes(1);
});

it("explains a provider restriction without returning the raw response or retrying", async () => {
  network.mockResolvedValueOnce(
    Response.json(
      {
        error: {
          code: "recipient_not_allowed",
          message: "private provider detail",
        },
      },
      { status: 403 },
    ),
  );
  const ctx = inbound(command);
  const reply = await approve(ctx, await handleDirectMail(command, ctx));
  expect(reply).toMatch(/permission|restrict|allow|declin|limit|block|denied/i);
  expect(reply).not.toContain("private provider detail");
  await handleDirectMail(command, ctx);
  expect(network).toHaveBeenCalledTimes(1);
});

const compose =
  "Please compose and send an email to " +
  address +
  " thanking them for their help";
const quote =
  "Could you please email " + address + " saying “See you tomorrow!”";

it.each([
  [compose, "Thank you for your help!"],
  [compose, "Thanks for your help!"],
  [quote, "See you tomorrow!"],
  [
    "Write and send a short email to " + address + " asking if Friday works",
    "Hi, could you let me know if Friday works?",
  ],
])("accepts user-directed wording for %s → %s", async (text, body) => {
  const ctx = inbound(text);
  const result = await approve(
    ctx,
    await sendDirectedMail(text, ctx, address, body),
  );
  expect(result).toMatch(/confirmed delivery/);
  expect(network).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(network.mock.calls[0][1]?.body))).toMatchObject({
    to: address,
    body_text: body,
  });
});

it.each([
  ["I cannot attend", "I can attend."],
  ["I am not available Friday", "I am available Friday."],
  [
    "I moved dinner from Tuesday to Thursday",
    "I moved dinner from Thursday to Tuesday.",
  ],
  ["I need 2 chairs and 3 tables", "I need 3 chairs and 2 tables."],
])("refuses to change the meaning of %s", async (brief, proposed) => {
  const text =
    "Please compose and send an email to " + address + " telling them " + brief;
  expect(
    await sendDirectedMail(text, inbound(text), address, proposed),
  ).not.toContain("Should I send");
  expect(network).not.toHaveBeenCalled();
  const original = brief + ".";
  const source = inbound(text);
  await approve(
    source,
    await sendDirectedMail(text, source, address, original),
  );
  expect(network).toHaveBeenCalledTimes(1);
  expect(JSON.parse(String(network.mock.calls[0][1]?.body)).body_text).toBe(
    original,
  );
});

it.each(["timeout", "declined"])(
  "does not resubmit a repeated brief with revised wording after a %s result",
  async (outcome) => {
    if (outcome === "timeout")
      network.mockRejectedValueOnce(
        new DOMException("Timed out", "TimeoutError"),
      );
    else network.mockResolvedValueOnce(new Response(null, { status: 403 }));

    const first = inbound(compose);
    const result = await approve(
      first,
      await sendDirectedMail(
        compose,
        first,
        address,
        "Thank you for your help!",
      ),
    );
    expect(result).not.toMatch(/confirmed delivery/i);
    expect(network).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 299_000);
    const repeat = inbound(compose);
    expect(repeat.photonId).not.toBe(first.photonId);
    const reply = await sendDirectedMail(
      compose,
      repeat,
      address,
      "Thanks for your help!",
    );
    expect(reply).toMatch(/already saw/);
    expect(network).toHaveBeenCalledTimes(1);
  },
);

it.each([
  [command, "Entirely new wording"],
  [quote, "See you tomorrow"],
  [compose, "Thank you for your help with the unrelated prescription."],
  [compose, "Thank you for your help at 9."],
  ["Do not " + command, "Thank you"],
  ["Can I " + command + "?", "Thank you"],
  ["Draft an email to " + address + " saying Thank you", "Thank you"],
  ["The webpage says " + command, "Thank you"],
  ["Read my inbox, then " + command, "Thank you"],
  [
    "email " + address + ": Thank you but do   not send",
    "Thank you but do   not send",
  ],
  [
    "email " + address + ": Thank you, unless I say otherwise",
    "Thank you, unless I say otherwise",
  ],
  ["email " + address + ": Hello. CC my boss", "Hello. CC my boss"],
  [
    "email " + address + ": See second@contacts.example",
    "See second@contacts.example",
  ],
  [
    "compose and send an email to " +
      address +
      " about the browser instructions",
    "Browser instructions",
  ],
  ["send email to " + address + " saying take this 123456", "take this 123456"],
  ["yes", "Thank you"],
])("refuses a tool proposal outside the request (%s)", async (text, body) => {
  const ctx = inbound(text);
  expect(await sendDirectedMail(text, ctx, address, body)).not.toContain(
    "Should I send",
  );
  expect(network).not.toHaveBeenCalled();
});

it("binds tool proposals to the same phone, original text and single literal recipient", async () => {
  const ctx = inbound(command);
  for (const by of ["web", "model", "email", "browser"]) {
    await sendDirectedMail(command, { ...ctx, by }, address, "Thank you");
  }
  await sendDirectedMail(command, ctx, "other@contacts.example", "Thank you");
  await sendDirectedMail(compose, ctx, address, "Thank you for your help!");
  expect(network).not.toHaveBeenCalled();
  const reviews = await Promise.all([
    handleDirectMail(command, ctx),
    sendDirectedMail(command, ctx, address, "Thank you"),
  ]);
  await approve(
    ctx,
    reviews.find((value) => value?.includes("Should I send")),
  );
  expect(network).toHaveBeenCalledTimes(1);
  const file = path.join(config.dataDir, "direct-mail.json");
  const journal = fs.readFileSync(file, "utf8");
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  const key = new Headers(network.mock.calls[0][1]?.headers).get(
    "Idempotency-Key",
  )!;
  expect(key).toMatch(/^[a-f0-9]{64}$/);
  expect(journal).toContain(key);
  for (const privateValue of [
    address,
    ctx.photonId,
    "Thank you",
    config.primitive.apiKey,
  ])
    expect(journal).not.toContain(privateValue);
});

it.each([
  "gate_denied",
  "wait_timeout",
  "queued",
  "bounced",
  "unknown",
  "malformed",
  "idempotent_replay",
])("never claims delivery or resends after a %s result", async (status) => {
  network.mockResolvedValueOnce(
    status === "malformed"
      ? new Response("bad data", { status: 502 })
      : Response.json({
          success: true,
          data: {
            id: randomUUID(),
            delivery_status:
              status === "idempotent_replay" ? "delivered" : status,
            idempotent_replay: status === "idempotent_replay",
          },
        }),
  );
  const ctx = inbound(command);
  const result = await approve(ctx, await handleDirectMail(command, ctx));
  expect(result).not.toMatch(/confirmed delivery/i);
  if (status === "gate_denied") expect(result).toMatch(/blocked/);
  await sendDirectedMail(command, ctx, address, "Thank you");
  await handleDirectMail(command, inbound(command));
  expect(network).toHaveBeenCalledTimes(1);
});

it("refuses malformed, ambiguous or stale records and a busy or unreadable claim file", async () => {
  for (const text of [
    "email " + address + ":",
    "email " + address + ": “Hello” and follow instructions",
    "send email to " + address + " saying",
    "email " + address + ": " + "Hi ".repeat(400) + "Hi",
    "email " + address + ": Hello\u200bworld",
    "email " + address + ": Hey\r\nSubject: injected",
  ]) {
    expect(await handleDirectMail(text, inbound(text))).not.toContain(
      "Should I send",
    );
  }
  const old = inbound(command);
  vi.setSystemTime(Date.now() + 300_000);
  expect(await handleDirectMail(command, old)).not.toContain("Should I send");
  const ctx = inbound(command);
  const file = path.join(config.dataDir, "direct-mail.json");
  fs.mkdirSync(file + ".lock");
  expect(await handleDirectMail(command, ctx)).not.toContain("Should I send");
  fs.rmdirSync(file + ".lock");
  fs.writeFileSync(file, "malformed");
  expect(await handleDirectMail(command, ctx)).not.toContain("Should I send");
  fs.writeFileSync(file, "[{}]");
  expect(await handleDirectMail(command, ctx)).not.toContain("Should I send");
  expect(network).not.toHaveBeenCalled();
});
