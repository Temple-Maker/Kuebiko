import { spawnSync } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST as photon } from "@/app/api/photon/webhook/route";
import { POST as primitive } from "@/app/api/primitive/webhook/route";
import type { PhotonEvent } from "@/lib/adapters/photon";
import { config } from "@/lib/config";
import { mailbox } from "@/lib/mailbox/state";
import { now, read } from "@/lib/store";

const key = randomBytes(32);
const address = "pilot@synthetic-inbox.primitive.email";
const note = "Please confirm the time for the synthetic visit.";
const network = vi.fn<typeof fetch>();

beforeEach(() => {
  const original = {
    dataDir: config.dataDir,
    photon: config.photon,
    primitive: config.primitive,
  };
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-phone-mail-"));
  config.dataDir = temp;
  config.photon = {
    apiKey: "",
    projectId: "pilot",
    spaceId: "family",
    webhookSecret: "whsec_" + key.toString("base64"),
    mock: true,
  };
  // Exercise the managed path with a synthetic response. No provider calls.
  config.primitive = {
    apiKey: randomUUID(),
    from: address,
    notifyTo: "",
    webhookSecret: randomUUID(),
    mock: false,
  };
  vi.stubEnv("PHOTON_SENDER_ID", "florence");
  vi.stubEnv("FAMILY_OFFLINE", "1");
  vi.stubGlobal(
    "fetch",
    network
      .mockReset()
      .mockImplementation(async () =>
        Response.json({
          success: true,
          data: { id: randomUUID(), delivery_status: "delivered" },
        }),
      ),
  );
  return () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, original);
    fs.rmSync(temp, { recursive: true, force: true });
  };
});

async function phone(
  text: string,
  options: { id?: string; person?: string; createdAt?: string } = {},
) {
  const body = JSON.stringify({
    type: "message.received",
    data: {
      projectId: "pilot",
      object: {
        id: options.id ?? randomUUID(),
        platform: "imessage",
        createdAt: options.createdAt ?? now(),
        space: { id: "family", kind: "direct" },
        receivedBy: { id: "florence" },
        sentBy: { id: options.person ?? "parent", kind: "human" },
        content: { type: "text", text },
      },
    },
  } satisfies PhotonEvent);
  const delivery = randomUUID();
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", key)
    .update([delivery, ts, body].join("."))
    .digest("base64");
  const response = await photon(
    new Request("http://localhost/api/photon/webhook", {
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
  return read().messages.find((m) => m.id === "reply-" + delivery)?.text;
}

async function receive(
  options: {
    id?: string;
    body?: string;
    subject?: string;
    tamper?: boolean;
  } = {},
) {
  const sent = JSON.parse(String(network.mock.calls[0][1]?.body));
  const body = JSON.stringify({
    event: "email.received",
    email: {
      id: options.id ?? randomUUID(),
      received_at: now(),
      smtp: { rcpt_to: [sent.to] },
      headers: { from: sent.from, subject: options.subject ?? sent.subject },
      parsed: { body_text: options.body ?? sent.body_text },
      analysis: { sender: { authenticated: true, basis: "primitive_sender" } },
    },
  });
  const ts = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", config.primitive.webhookSecret)
    .update(ts + "." + body)
    .digest("hex");
  const response = await primitive(
    new Request("http://localhost/api/primitive/webhook", {
      method: "POST",
      body: options.tamper ? body + " " : body,
      headers: { "Primitive-Signature": "t=" + ts + ",v1=" + sig },
    }),
  );
  expect(response.status).toBe(options.tamper ? 401 : 200);
}

function verify(status: string) {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/verify-mail.ts"],
    {
      env: { NODE_ENV: "test", DATA_DIR: config.dataDir },
      encoding: "utf8",
      timeout: 5000,
    },
  );
  expect(result.stderr).toBe("");
  expect(result.stdout).toBe(JSON.stringify({ status }) + "\n");
  expect(result.status).toBe(status === "matched" ? 0 : 1);
}

it("matches a signed self-delivery to the confirmed Photon preview exactly once", async () => {
  const first = { id: randomUUID(), createdAt: now() };
  const draft = "Draft an email saying " + note;
  expect(await phone(draft, first)).toContain(note);
  expect(await phone(draft, first)).toBeUndefined();
  verify("unconfirmed_draft");
  await phone("yes");
  await phone("send email!");
  await phone("send email", { person: "stranger" });
  await phone("send email", {
    createdAt: new Date(Date.now() - 60_000).toISOString(),
  });
  expect(network).not.toHaveBeenCalled();

  const confirm = { id: randomUUID(), createdAt: now() };
  expect(await phone("send email", confirm)).toContain("confirmed delivery");
  expect(await phone("send email", confirm)).toBeUndefined();
  expect(await phone("send email")).toContain("Nothing sent");
  expect(network).toHaveBeenCalledTimes(1);
  await receive({ tamper: true });
  expect(mailbox().inbox).toHaveLength(0);
  verify("awaiting_inbound");

  const id = randomUUID();
  await receive({ id });
  await receive({ id });
  expect(mailbox().inbox).toHaveLength(1);
  expect(await phone("What’s in my inbox?")).toContain("1 total");
  expect(await phone("Read email 1")).toContain(note);
  const before = [read(), mailbox()];
  verify("matched");
  expect([read(), mailbox()]).toEqual(before);
});

it("rejects mismatched and ambiguous inbox records even after provider success", async () => {
  await phone("draft email: " + note);
  await phone("send email");
  await receive({ subject: "Unrelated test note" });
  verify("awaiting_inbound");
  await receive({ body: "Different body" });
  verify("inbound_mismatch");
  await receive();
  verify("ambiguous_inbound");
});

it("can establish arrival after a timeout without a second submission", async () => {
  network.mockRejectedValueOnce(new Error("transport timeout"));
  await phone("draft email: " + note);
  expect(await phone("send email")).toContain("couldn’t verify");
  expect(await phone("send email")).toContain("Nothing sent");
  await receive();
  verify("matched");
  expect(network).toHaveBeenCalledTimes(1);
});

it("requires an outgoing preview and a confirmation from that same channel", async () => {
  await phone("draft email: " + note);
  await phone("send email");
  await receive();
  const transcript = read();
  const file = path.join(config.dataDir, "db.json");
  const confirmation = transcript.messages.find(
    (m) => m.text === "send email",
  )!;
  confirmation.channel = "console";
  fs.writeFileSync(file, JSON.stringify(transcript));
  verify("missing_confirmation");
  confirmation.channel = "photon";
  const preview = transcript.messages.find((m) =>
    m.text.startsWith("Primitive · To "),
  )!;
  preview.direction = "in";
  fs.writeFileSync(file, JSON.stringify(transcript));
  verify("ambiguous_or_missing_preview");
});

it("does not count an offline delivery or disclose corrupt mailbox content", async () => {
  config.primitive.mock = true;
  await phone("draft email: " + note);
  await phone("send email");
  expect(await phone("Read email 1")).toContain(note);
  expect(network).not.toHaveBeenCalled();
  verify("local_only");
  fs.writeFileSync(path.join(config.dataDir, "mailbox.json"), note);
  verify("unreadable_state");
});
