import { createHmac, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/primitive/webhook/route";
import { config } from "@/lib/config";
import { dispute, pay } from "@/lib/accounts";
import { booking, form } from "@/lib/care/types";
import { inboxLetters, latestInboundEmails, testInbox } from "@/lib/adapters/primitive";
import samples from "@/lib/family/mail.json";
import { checkSource } from "@/lib/mailbox/source";
import { changeMailbox, mailbox } from "@/lib/mailbox/state";
import { read, update } from "@/lib/store";

vi.mock("@/lib/adapters/notify", () => ({ notify: vi.fn() }));

const address = "test@fixture.primitive.email";
const secret = randomUUID();
const host = "https://api.primitive.dev/v1/emails";
const providerId = "private-envelope-123";
const network = vi.fn<typeof fetch>();
const sample = (id: string) => samples.find((m) => m.id === id)!;

beforeEach(() => {
  const prior = { dataDir: config.dataDir, primitive: config.primitive };
  const dir = mkdtempSync(join(tmpdir(), "primitive-source-"));
  config.dataDir = dir;
  config.primitive = {
    mock: false, apiKey: randomUUID(), webhookSecret: secret, from: address, notifyTo: "",
  };
  vi.stubEnv("FAMILY_OFFLINE", "1");
  vi.stubEnv("PRIMITIVE_ENDPOINT_ID", "");
  vi.stubEnv("KUEBIKO_CONTACTS", "");
  vi.stubGlobal("fetch", network.mockReset().mockRejectedValue(Error("offline")));
  return () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, prior);
    rmSync(dir, { recursive: true, force: true });
  };
});

async function receive(id = "bill", envelope = providerId) {
  const raw = JSON.stringify({
    event: "email.received",
    email: {
      id: envelope,
      received_at: new Date().toISOString(),
      smtp: { rcpt_to: [address] },
      headers: { from: address, subject: "Kuebiko " + id },
      parsed: { body_text: JSON.stringify(sample(id)) },
      analysis: { sender: { authenticated: true } },
    },
  });
  const time = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", secret).update(time + "." + raw).digest("hex");
  const response = await POST(new Request("http://localhost/api/primitive/webhook", {
    method: "POST", body: raw, headers: { "Primitive-Signature": `t=${time},v1=${sig}` },
  }));
  expect(response.status).toBe(200);
  expect(await response.text()).not.toContain(envelope);
}

function detail(id = "bill") {
  return {
    id: providerId,
    subject: "Kuebiko " + id,
    sender: address,
    recipient: address,
    from_verified: true,
    parsed: { body_text: JSON.stringify(sample(id)) },
  };
}
function success(data: unknown) {
  network.mockResolvedValueOnce(Response.json({ success: true, data }));
}

it.each([[booking, "family"], [form, "family"], [pay, "bill"], [dispute, "duplicate"]])(
  "verifies %s by the signed email ID and keeps it out of the family ledger and views",
  async (chore, id) => {
    await receive(id);
    await receive(id, "another-delivery");
    expect(mailbox().inbox).toHaveLength(1);
    expect(mailbox().inbox[0]).toMatchObject({ id, providerEmailId: providerId });
    expect(inboxLetters(testInbox()!)).toEqual([sample(id)]);
    expect(JSON.stringify([read(), latestInboundEmails()])).not.toContain(providerId);
    success(detail(id));
    expect(await checkSource(chore)).toBe("verified");
    expect(network).toHaveBeenCalledExactlyOnceWith(
      host + "/" + providerId,
      expect.objectContaining({ redirect: "error", cache: "no-store" }),
    );
  },
);

it.each([
  { id: "other-message" },
  { subject: "Other subject" },
  { sender: "wrong@example.org" },
  { recipient: "wrong@example.org" },
  { from_verified: false },
  { parsed: { body_text: "changed" } },
])("rejects contradictory provider detail %# without a second lookup", async (patch) => {
  await receive();
  success({ ...detail(), ...patch });
  expect(await checkSource(pay)).toBe("mismatch");
  expect(network).toHaveBeenCalledTimes(1);
});

it("does not replace an unavailable exact message with a subject match", async () => {
  await receive();
  network.mockRejectedValueOnce(new DOMException(providerId, "TimeoutError"));
  network.mockResolvedValueOnce(new Response("offline", { status: 503 }));
  for (let i = 0; i < 2; i++) expect(await checkSource(pay)).toBe("unavailable");
  expect(network.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(host + "/" + providerId));
});

it("rejects conflicting local copies and malformed IDs before any fetch", async () => {
  await receive();
  const row = mailbox().inbox[0];
  for (const id of ["", "../foreign", "id?other", "bad/id"]) {
    changeMailbox((box) => { box.inbox[0].providerEmailId = id; });
    expect(await checkSource(pay)).toBe("mismatch");
  }
  changeMailbox((box) => { box.inbox = [row, row]; });
  expect(await checkSource(pay)).toBe("mismatch");
  changeMailbox((box) => { box.inbox = [row, { ...row, id: "other" }]; });
  expect(await checkSource(pay)).toBe("mismatch");
  changeMailbox((box) => { box.inbox = [row]; });
  update((db) => { db.families.me.facts.copay!.amountUsd = 99; });
  expect(await checkSource(pay)).toBe("mismatch");
  expect(network).not.toHaveBeenCalled();
});

async function oldRecord() {
  await receive();
  changeMailbox((box) => { delete box.inbox[0].providerEmailId; });
  await receive("bill", "new-redelivery");
  expect(mailbox().inbox[0].providerEmailId).toBeUndefined();
}

it("verifies legacy mail only with a unique matching header and full body", async () => {
  await oldRecord();
  success([{ ...detail(), recipient: "other@example.org" }, detail()]);
  success(detail());
  expect(await checkSource(pay)).toBe("verified");
  expect(network).toHaveBeenCalledTimes(2);
  const [[list, first], [lookup, second]] = network.mock.calls;
  expect(new URL(String(list)).searchParams.get("search")).toBe("Kuebiko bill");
  expect(lookup).toBe(host + "/" + providerId);
  expect(first?.signal).toBe(second?.signal);
  success([detail()]);
  success({ ...detail(), from_verified: false });
  expect(await checkSource(pay)).toBe("mismatch");
});

it("refuses missing, ambiguous or truncated legacy results", async () => {
  await oldRecord();
  const unrelated = { ...detail(), subject: "Other" };
  for (const list of [
    [],
    [detail(), { ...detail(), id: "duplicate" }],
    [detail(), ...Array(9).fill(unrelated)],
    [{ ...detail(), id: "../message" }],
  ]) {
    success(list);
    expect(await checkSource(pay)).toBe("mismatch");
  }
  expect(network).toHaveBeenCalledTimes(4);
});

it("leaves local test mail and unrelated tasks offline", async () => {
  config.primitive.mock = true;
  await receive();
  expect(mailbox().inbox[0].providerEmailId).toBeUndefined();
  expect(await checkSource(pay)).toBeUndefined();
  config.primitive.mock = false;
  expect(await checkSource("unrelated")).toBeUndefined();
  expect(await checkSource(pay)).toBe("unavailable");
  expect(network).not.toHaveBeenCalled();
});
