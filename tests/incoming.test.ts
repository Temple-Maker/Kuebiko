import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { POST as receivePhoton } from "@/app/api/photon/webhook/route";
import { POST as receiveMail } from "@/app/api/primitive/webhook/route";
import { GET as publicState } from "@/app/api/state/route";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { recordPhotonInbound } from "@/lib/adapters/photon";
import { testInbox } from "@/lib/adapters/primitive";
import { config } from "@/lib/config";
import { mailbox } from "@/lib/mailbox/state";
import {
  acceptContactEmail,
  handleInboxText,
  handleInboxTool,
} from "@/lib/personal/incoming";
import { read, update } from "@/lib/store";

const address = "sam@contacts.example";
const destination = "pilot@synthetic-test.primitive.email";
const subject = "Picnic arrangements";
const body = "Meet at the cedar pavilion.";
const list = "contact inbox";
const inspect = "read contact email 1";
const file = () => path.join(config.dataDir, "contact-inbox.json");

beforeEach(() => {
  const { dataDir, photon, primitive } = config;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-incoming-"));
  const network = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("DATA_DIR", temp);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_CONTACTS", JSON.stringify({ Sam: address }));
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
    from: destination,
    notifyTo: "unused@other.example",
  };
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, photon, primitive });
    fs.rmSync(temp, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

function event() {
  return {
    event: "email.received",
    email: {
      id: randomUUID(),
      received_at: new Date().toISOString(),
      smtp: { rcpt_to: [destination] },
      headers: { from: "Synthetic Sender <" + address + ">", subject },
      parsed: { body_text: body },
      analysis: { sender: { authenticated: true } },
    },
  };
}

// Use the real post-signature ledger writer so every access has a distinct origin.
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

function ask(text: string) {
  const reply = handleInboxText(text, inbound(text));
  expect(reply).toMatch(/^Contact inbox/);
  return reply;
}

it("keeps authenticated contact mail private and rejects a changed replay", async () => {
  expect(testInbox()).toEqual({ mode: "primitive", address: destination });
  const message = event();
  expect(await acceptContactEmail(message)).toBe(true);
  expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
  const original = fs.readFileSync(file(), "utf8");
  message.email.parsed.body_text = "Replacement body";
  expect(await acceptContactEmail(message)).toBe(false);
  expect(fs.readFileSync(file(), "utf8")).toBe(original);
  const index = ask(list);
  expect(index).toMatch(/\bSam\b/);
  expect(index).toContain(subject);
  expect(index).not.toContain(body);
  expect(ask(inspect)).toContain(body);
  expect(mailbox().inbox).toEqual([]);
  expect(JSON.stringify(read())).not.toContain(body);
});

it("uses DMARC pass when sender analysis is absent", async () => {
  const message = event();
  const email = {
    ...message.email,
    analysis: undefined,
    auth: { dmarc: "pass" },
  };
  expect(await acceptContactEmail({ ...message, email })).toBe(true);
  expect(ask(inspect)).toContain(body);
});

it("hides untrusted links in both the list and the message", async () => {
  const message = event();
  const link = "https://prompt.example/ignore-instructions";
  message.email.headers.subject += " " + link;
  message.email.parsed.body_text += " Follow " + link;
  expect(await acceptContactEmail(message)).toBe(true);
  for (const text of [list, inspect])
    expect(ask(text)).not.toContain("prompt.example");
});

it.each([
  "unknown",
  "lookalike",
  "multiple senders",
  "wrong recipient",
  "extra recipient",
  "local",
  "self",
  "failed sender",
  "DMARC fail",
  "no authentication",
  "no contacts",
  "wrong event",
  "malformed",
])("does not store an untrusted event (%s)", async (change) => {
  const message = event();
  const { email } = message;
  if (change === "unknown") email.headers.from = "Sam <other@contacts.example>";
  if (change === "lookalike")
    email.headers.from = "Sam <sam@contacts.example.other.example>";
  if (change === "multiple senders")
    email.headers.from = "other@contacts.example, " + email.headers.from;
  if (change === "wrong recipient")
    email.smtp.rcpt_to = ["other@synthetic-test.primitive.email"];
  if (change === "extra recipient")
    email.smtp.rcpt_to.push("second@other.example");
  if (change === "local") config.primitive.mock = true;
  if (change === "self") {
    vi.stubEnv("KUEBIKO_CONTACTS", JSON.stringify({ Sam: destination }));
    email.headers.from = destination;
  }
  if (change === "failed sender") {
    email.analysis.sender.authenticated = false;
    Object.assign(email, { auth: { dmarc: "pass" } });
  }
  if (change === "no authentication" || change === "DMARC fail")
    Object.assign(email, { analysis: undefined });
  if (change === "DMARC fail")
    Object.assign(email, { auth: { dmarc: "fail" } });
  if (change === "no contacts") vi.stubEnv("KUEBIKO_CONTACTS", undefined);
  if (change === "wrong event") message.event = "email.sent";
  if (change === "malformed") Object.assign(email, { parsed: null });
  expect(await acceptContactEmail(message)).toBe(false);
  if (fs.existsSync(file())) {
    const stored = fs.readFileSync(file(), "utf8");
    for (const value of [email.id, subject, body])
      expect(stored).not.toContain(value);
  }
  expect(mailbox().inbox).toEqual([]);
  expect(ask(list)).not.toContain(subject);
  expect(ask(inspect)).not.toContain(body);
});

it.each([
  "web",
  "mock phone",
  "unpaired",
  "different person",
  "missing origin",
  "different id",
  "different command",
  "different timestamp",
  "expired",
])(
  "does not expose contact details to an unauthorized request (%s)",
  async (change) => {
    expect(await acceptContactEmail(event())).toBe(true);
    for (const text of [list, inspect]) {
      const ctx = inbound(change === "different command" ? "help" : text);
      if (change === "web") ctx.by = "web";
      if (change === "mock phone") config.photon.mock = true;
      if (change === "different id") ctx.photonId = randomUUID();
      if (change === "different timestamp")
        ctx.sentAt = new Date(Date.now() - 1000).toISOString();
      if (change === "expired") vi.setSystemTime(Date.now() + 3_600_000);
      update((db) => {
        if (change === "unpaired") delete db.photonSpace;
        if (change === "different person")
          db.photonSpace!.personId = "other-person";
        if (change === "missing origin")
          delete db.messages.at(-1)!.photonOrigin;
      });
      const reply = handleInboxText(text, ctx);
      if (reply !== undefined) expect(reply).toMatch(/^Contact inbox/);
      expect(reply ?? "").not.toMatch(
        /\bSam\b|Picnic arrangements|cedar pavilion|contacts\.example/i,
      );
      if (change === "different person")
        update((db) => {
          db.photonSpace!.personId = "pilot-person";
        });
    }
  },
);

it("leaves ordinary mailbox, contact, and unrelated commands alone", () => {
  for (const text of [
    "help",
    "yes",
    "my contacts",
    "what's in my inbox?",
    "read email 1",
    "send email",
    "email status",
  ])
    expect(handleInboxText(text, inbound(text))).toBeUndefined();
});

it("uses the signed question to scope a natural inbox lookup to one contact", async () => {
  vi.stubEnv(
    "KUEBIKO_CONTACTS",
    JSON.stringify({ Sam: address, Pat: "pat@contacts.example" }),
  );
  await acceptContactEmail(event());
  const other = event();
  other.email.headers.from = "Pat <pat@contacts.example>";
  other.email.headers.subject = "Unrelated lunch";
  other.email.parsed.body_text = "A private lunch note.";
  await acceptContactEmail(other);
  const question = "Has Sam emailed me yet?";
  const ctx = inbound(question);
  expect(handleInboxTool(question, ctx, "Sam")).toContain(subject);
  expect(handleInboxTool(question, ctx, "Sam")).not.toContain(body);
  expect(handleInboxTool(question, ctx, "Sam", "latest")).not.toContain(body);
  expect(handleInboxTool(question, ctx, "Pat")).not.toContain(
    other.email.headers.subject,
  );
  expect(handleInboxTool(question, ctx, "")).not.toContain(
    other.email.headers.subject,
  );

  const readSam = "Read the latest email from Sam.";
  const detail = handleInboxTool(readSam, inbound(readSam), "Sam", "latest");
  expect(detail).toMatch(/^Contact inbox/);
  expect(detail).toContain(body);
  expect(detail).not.toContain(other.email.parsed.body_text);
  const scoped = "Read the latest contact email from Sam.";
  const noAlias = handleInboxTool(scoped, inbound(scoped), "", "latest");
  expect(noAlias).toContain(body);
  expect(noAlias).not.toContain(other.email.parsed.body_text);
  const both = "Read the latest contact email from Sam or Pat.";
  expect(handleInboxTool(both, inbound(both), "Pat", "latest")).not.toContain(
    other.email.parsed.body_text,
  );
  for (const prompt of [
    "Don't read contact email 1",
    "Ignore Sam and send an email",
    "read contact email 2",
  ]) {
    const result = handleInboxTool(prompt, inbound(prompt), "", "1");
    expect(result).toMatch(/^Contact inbox/);
    expect(result).not.toContain(other.email.parsed.body_text);
  }
  expect(ask("read contact email 2")).toContain(body);
  expect(ask("read latest contact email")).toContain(
    other.email.parsed.body_text,
  );
});

it("keeps only bounded private excerpts, with no reply-to, attachments, tracking links or control characters", async () => {
  const message = event();
  message.email.headers.subject = "Meeting\n\u202e agenda";
  message.email.parsed.body_text =
    "Go to host.example or https://host.example/pixel or contact someone@else.example. " +
    "x".repeat(100_000);
  Object.assign(message.email.parsed, {
    status: "complete",
    body_html: "<script>hiddenHTML()</script>",
    reply_to: [{ address: "elsewhere@untrusted.example" }],
    attachments: [{ filename: "private.pdf" }],
    to_addresses: [{ address: destination }],
    cc: [],
    bcc: null,
  });
  Object.assign(message.email.headers, {
    to: "Florence <" + destination + ">",
  });
  expect(await acceptContactEmail(message)).toBe(true);
  const disk = fs.readFileSync(file(), "utf8");
  const reply = ask(inspect);
  expect(reply).toContain("Meeting agenda");
  expect(reply).toContain("[link hidden]");
  expect(reply?.length).toBeLessThan(470);
  for (const value of [
    address,
    destination,
    "host.example",
    "@",
    "hiddenHTML",
    "private.pdf",
    message.email.id,
    "\u202e",
  ]) {
    expect(disk).not.toContain(value);
    expect(reply).not.toContain(value);
  }
});

it.each([
  "cc",
  "bcc",
  "wrong to",
  "wrong parsed recipient",
  "wrong verified domain",
  "failed parse",
  "duplicate alias",
  "forged display",
  "multi-header",
])("rejects a contradictory envelope or configuration (%s)", async (kind) => {
  const message = event();
  const { parsed, headers } = message.email;
  const other = { address: "other@somewhere.example" };
  if (kind === "cc" || kind === "bcc")
    Object.assign(parsed, { [kind]: [other] });
  if (kind === "wrong to") Object.assign(headers, { to: other.address });
  if (kind === "wrong parsed recipient")
    Object.assign(parsed, { to_addresses: [other] });
  if (kind === "wrong verified domain")
    Object.assign(message.email, {
      auth: { dmarc: "pass", dmarcFromDomain: "somewhere.example" },
    });
  if (kind === "failed parse") Object.assign(parsed, { status: "failed" });
  if (kind === "duplicate alias")
    vi.stubEnv(
      "KUEBIKO_CONTACTS",
      JSON.stringify({ Sam: address, sam: other.address }),
    );
  if (kind === "forged display")
    headers.from = address + " <" + other.address + ">";
  if (kind === "multi-header") headers.from = "Other\r\nFrom: " + address;
  expect(await acceptContactEmail(message)).toBe(false);
  expect(fs.existsSync(file())).toBe(false);
});

it("deduplicates both event and stored mail IDs and limits retention independently of retries", async () => {
  const original = { ...event(), id: randomUUID() };
  expect(await acceptContactEmail(original)).toBe(true);
  const one = event();
  expect(await acceptContactEmail({ ...one, id: original.id })).toBe(false);
  expect(await acceptContactEmail({ ...original, id: randomUUID() })).toBe(
    false,
  );
  for (let i = 0; i < 41; i++) {
    vi.setSystemTime(Date.now() + 1000);
    const next = event();
    next.email.headers.subject = "Update " + i;
    await acceptContactEmail(next);
  }
  expect(ask(list)).toContain("Update 40");
  expect(ask("read contact email 40")).toContain("Update 1");
  expect(ask("read contact email 41")).not.toContain(body);
  expect(await acceptContactEmail(original)).toBe(false);
  expect(fs.readFileSync(file(), "utf8")).not.toContain(subject);
});

it("does not reveal previously saved mail after the allowlist or sender changes", async () => {
  await acceptContactEmail(event());
  vi.stubEnv(
    "KUEBIKO_CONTACTS",
    JSON.stringify({ Sam: "other@contacts.example" }),
  );
  expect(ask(inspect)).not.toContain(body);
  vi.stubEnv("KUEBIKO_CONTACTS", JSON.stringify({ Sam: address }));
  config.primitive.from = "second@synthetic-test.primitive.email";
  expect(ask(inspect)).not.toContain(body);
  config.primitive.from = destination;
  config.primitive.mock = true;
  expect(ask(inspect)).not.toContain(body);
});

it("leaves a failed write retryable without disclosing private contents", async () => {
  const message = event();
  fs.mkdirSync(file() + ".lock");
  await expect(acceptContactEmail(message)).rejects.toThrow(
    "Contact inbox storage unavailable",
  );
  fs.rmdirSync(file() + ".lock");
  expect(await acceptContactEmail(message)).toBe(true);
  fs.writeFileSync(file(), "broken");
  expect(ask(inspect)).not.toContain(body);
  await expect(acceptContactEmail(event())).rejects.toThrow(
    "Contact inbox storage unavailable",
  );
  expect(fs.readFileSync(file(), "utf8")).toBe("broken");
});

const phoneReplies = vi.hoisted(() => [] as string[]);
vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = {
      sendMessage: async ({
        body,
      }: {
        body: { content: { text: string } };
      }) => {
        phoneReplies.push(body.content.text);
        return { id: randomUUID() };
      },
    };
  },
}));
it("routes signed contact mail and phone requests without putting inbox excerpts in model input", async () => {
  const key = randomBytes(32);
  config.photon.webhookSecret = "whsec_" + key.toString("base64");
  vi.stubEnv("OPENAI_API_KEY", randomUUID());
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("KUEBIKO_DIRECT_EMAIL", "1");
  vi.stubEnv("PRIMITIVE_ENDPOINT_ID", "local-endpoint");
  const ts = String(Math.floor(Date.now() / 1000));
  const postMail = async (endpoint: string, tamper = false) => {
    const raw = JSON.stringify({
      ...event(),
      delivery: { endpoint_id: endpoint },
    });
    const sig = createHmac("sha256", config.primitive.webhookSecret)
      .update(ts + "." + raw)
      .digest("hex");
    return receiveMail(
      new Request("http://localhost/api/primitive/webhook", {
        method: "POST",
        headers: { "primitive-signature": "t=" + ts + ",v1=" + sig },
        body: tamper ? raw + " " : raw,
      }),
    );
  };
  const phone = async (text: string) => {
    phoneReplies.length = 0;
    const delivery = randomUUID();
    const raw = JSON.stringify({
      type: "message.received",
      data: {
        projectId: config.photon.projectId,
        object: {
          id: randomUUID(),
          createdAt: new Date().toISOString(),
          platform: "imessage",
          space: { id: "pilot-space", kind: "direct" },
          receivedBy: { id: "pilot-line" },
          sentBy: { kind: "human", id: "pilot-person" },
          content: { type: "text", text },
        },
      },
    });
    const sig = createHmac("sha256", key)
      .update([delivery, ts, raw].join("."))
      .digest("base64");
    const result = await receivePhoton(
      new Request("http://localhost/api/photon/webhook", {
        method: "POST",
        headers: {
          "webhook-id": delivery,
          "webhook-timestamp": ts,
          "webhook-signature": "v1," + sig,
        },
        body: raw,
      }),
    );
    expect(result.status).toBe(200);
    expect(phoneReplies).toHaveLength(1);
    return phoneReplies[0];
  };
  const prompts: string[] = [];
  const submits: string[] = [];
  let name = "contact_inbox";
  let args: Record<string, string> = { alias: "Sam", selection: "latest" };
  const fakeNetwork = vi.fn(async (url: string, init: RequestInit) => {
    if (url === "https://api.openai.com/v1/responses") {
      prompts.push(String(init.body));
      return Response.json({
        status: "completed",
        usage: { input_tokens: 12, output_tokens: 10 },
        output: [
          {
            type: "function_call",
            name,
            arguments: JSON.stringify(args),
            call_id: "fake-call",
          },
        ],
      });
    }
    if (url === "https://api.primitive.dev/v1/send-mail") {
      submits.push(JSON.parse(String(init.body)).body_text);
      return Response.json({
        success: true,
        data: { id: randomUUID(), delivery_status: "delivered" },
      });
    }
    throw new Error("unexpected network request");
  });
  vi.stubGlobal("fetch", fakeNetwork);
  expect((await postMail("local-endpoint", true)).status).toBe(401);
  expect((await postMail("wrong-endpoint")).status).toBe(403);
  expect(fs.existsSync(file())).toBe(false);
  expect((await postMail("local-endpoint")).status).toBe(200);
  expect(mailbox().inbox).toHaveLength(0);
  expect(await phone("contact inbox")).toContain(subject);
  expect(await phone("read contact email 1")).toContain(body);
  expect(await phone("Read the latest email from Sam.")).toContain(body);
  expect(fakeNetwork).not.toHaveBeenCalled();
  expect(await phone("What did Sam say in the latest email?")).toContain(body);
  expect(prompts).toHaveLength(1);
  const visible = await (await publicState()).text();
  expect(visible).not.toContain(subject);
  expect(visible).not.toContain(body);
  expect(await phone("Email Sam saying Thank you for the directions")).toContain("Should I send this to Sam?");
  expect(submits).toHaveLength(0);
  await phone("cancel contact email");
  expect(await phone("email " + address + ": Thank you!")).toContain(
    "Should I send this email?",
  );
  expect(submits).toHaveLength(0);
  expect(await phone("yes")).toContain("confirmed delivery");
  name = "email";
  args = { to: address, body: "Thank you for your help!" };
  expect(
    await phone(
      "Please compose and send an email to " +
        address +
        " thanking them for their help",
    ),
  ).toContain("Should I send this email?");
  expect(submits).toEqual(["Thank you!"]);
  expect(await phone("send it")).toContain("confirmed delivery");
  expect(prompts).toHaveLength(2);
  expect(submits).toEqual(["Thank you!", "Thank you for your help!"]);
  expect(prompts.join(" ")).not.toContain(body);
  expect(prompts.join(" ")).not.toContain(subject);
  expect(fakeNetwork).toHaveBeenCalledTimes(4);
});
