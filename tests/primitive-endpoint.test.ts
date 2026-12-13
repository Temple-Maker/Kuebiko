import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/primitive/webhook/route";
import { config } from "@/lib/config";
import { mailbox } from "@/lib/mailbox/state";

const address = "inbox@synthetic-test.primitive.email";
const secret = crypto.randomBytes(32).toString("hex");
const endpoint = "ep_Test";

beforeEach(() => {
  const { dataDir, primitive } = config;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-endpoint-"));
  config.dataDir = tmp;
  config.primitive = {
    ...primitive,
    from: address,
    webhookSecret: secret,
    mock: true,
  };
  vi.stubEnv("PRIMITIVE_ENDPOINT_ID", endpoint);
  return () => {
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, primitive });
    fs.rmSync(tmp, { recursive: true, force: true });
  };
});

function message(delivery?: unknown) {
  return JSON.stringify({
    event: "email.received",
    delivery,
    email: {
      id: crypto.randomUUID(),
      received_at: new Date().toISOString(),
      smtp: { rcpt_to: [address] },
      headers: { from: address, subject: "Test" },
      parsed: { body_text: "Synthetic note" },
    },
  });
}

function post(body: string, signed: string | null = body) {
  // A matching header alone must never authorize the delivery.
  const headers = new Headers({ "X-Primitive-Endpoint-Id": endpoint });
  if (signed !== null) {
    const time = Math.floor(Date.now() / 1000);
    const sig = crypto
      .createHmac("sha256", secret)
      .update(time + "." + signed)
      .digest("hex");
    headers.set("Primitive-Signature", "t=" + time + ",v1=" + sig);
  }
  return POST(
    new Request("http://localhost/api/primitive/webhook", {
      method: "POST",
      headers,
      body,
    }),
  );
}

it("accepts a signed delivery for the configured endpoint", async () => {
  const raw = message({ endpoint_id: endpoint, attempt: 1 });
  expect((await post(raw)).status).toBe(200);
  expect(mailbox().inbox).toHaveLength(1);
});

it("rejects missing, malformed or mismatched signed endpoint IDs before ingestion", async () => {
  for (const delivery of [
    undefined,
    null,
    {},
    { endpoint_id: [endpoint] },
    { endpoint_id: endpoint.toLowerCase() },
    { endpoint_id: endpoint + " " },
  ]) {
    expect((await post(message(delivery))).status).toBe(403);
  }
  expect(mailbox().inbox).toEqual([]);
});

it("checks the signature before parsing JSON or checking the endpoint", async () => {
  const raw = message({ endpoint_id: endpoint });
  expect((await post(raw, null)).status).toBe(401);
  expect((await post(message(), raw)).status).toBe(401);
  expect((await post("{", null)).status).toBe(401);
  expect((await post("{")).status).toBe(400);
  expect(mailbox().inbox).toEqual([]);
});

it.each([undefined, ""])(
  "accepts signed mail without delivery metadata when PRIMITIVE_ENDPOINT_ID is %j",
  async (value) => {
    vi.stubEnv("PRIMITIVE_ENDPOINT_ID", value);
    expect((await post(message())).status).toBe(200);
    expect(mailbox().inbox).toHaveLength(1);
  },
);
