import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { recordInboundEmail } from "@/lib/adapters/primitive";
import { config } from "@/lib/config";
import samples from "@/lib/family/mail.json";
import { ingest } from "@/lib/family/record";
import { mailbox } from "@/lib/mailbox/state";
import { read } from "@/lib/store";

const address = "pilot@synthetic-inbox.primitive.email";
const matched = {
  status: "matched",
  expected: 12,
  inboxMatched: 12,
  ledgerMatched: 12,
  sameManagedInbox: true,
  speechSourced: true,
  iepSourced: true,
  copaySourced: true,
  trapExcluded: true,
};
let db: ReturnType<typeof read>;
let box: ReturnType<typeof mailbox>;

beforeEach(async ({ onTestFinished }) => {
  const saved = { dataDir: config.dataDir, primitive: config.primitive };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-fixtures-"));
  config.dataDir = dir;
  config.primitive = {
    from: address,
    apiKey: "synthetic",
    webhookSecret: "synthetic",
    mock: false,
    notifyTo: "",
  };
  vi.stubEnv("FAMILY_OFFLINE", "1");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    Object.assign(config, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Seed first, then simulate arrival in reverse order. The records can agree
  // even when the incoming messages didn't create the family facts.
  for (const m of samples) await ingest(m, "me", false);
  for (const m of [...samples].reverse()) {
    await recordInboundEmail({
      event: "email.received",
      email: {
        id: "envelope-" + m.id,
        received_at: new Date().toISOString(),
        smtp: { rcpt_to: [address] },
        headers: { from: address, subject: "Kuebiko " + m.id },
        parsed: { body_text: JSON.stringify(m) },
        analysis: { sender: { authenticated: true } },
      },
    });
  }
  expect(fetch).not.toHaveBeenCalled();
  db = read();
  box = mailbox();
});

function run(expected: { status: string }, dir = config.dataDir) {
  const result = spawnSync(
    process.execPath,
    ["--import", "tsx", "scripts/verify-fixtures.ts"],
    { env: { NODE_ENV: "test", DATA_DIR: dir }, encoding: "utf8", timeout: 5000 },
  );
  expect(result.stderr).toBe("");
  expect(result.stdout).toBe(JSON.stringify(expected) + "\n");
  expect(result.status).toBe(expected.status === "matched" ? 0 : 1);
}

function check(changes?: Partial<typeof matched>) {
  for (const [name, data] of [["db.json", db], ["mailbox.json", box]] as const)
    fs.writeFileSync(path.join(config.dataDir, name), JSON.stringify(data));
  run(changes ? { ...matched, status: "incomplete", ...changes } : matched);
}

it("matches one managed inbox and ignores unrelated mail without changing either file", () => {
  db.deliveries.push("unrelated");
  box.inbox.push({
    ...box.inbox[0],
    id: "another-message",
    mode: "local",
    address: "other@example.test",
    body: "Never print this private text.",
  });
  check();
  expect(read()).toEqual(db);
  expect(mailbox()).toEqual(box);
});

it.each(["id", "from", "date", "subject", "body"] as const)(
  "requires an exact inbox %s",
  (field) => {
    box.inbox[0][field] += " ";
    check({ inboxMatched: 11, sameManagedInbox: false });
  },
);

it("rejects a duplicate even if only one copy has the expected text", () => {
  box.inbox.push({ ...box.inbox[0], body: "changed" });
  check({ inboxMatched: 11, sameManagedInbox: false });
});

it("rejects local copies, lookalike addresses and split managed inboxes", () => {
  for (const m of box.inbox) m.mode = "local";
  check({ inboxMatched: 0, sameManagedInbox: false });
  for (const m of box.inbox) {
    m.mode = "primitive";
    m.address = address + ".invalid";
  }
  check({ inboxMatched: 0, sameManagedInbox: false });
  for (const m of box.inbox) m.address = address;
  box.inbox[0].address = "other@synthetic-inbox.primitive.email";
  check({ sameManagedInbox: false });
});

it("requires each delivery once even when the ledger count is unchanged", () => {
  db.deliveries[0] = db.deliveries[1];
  check({ ledgerMatched: 10 });
});

it("checks the latest appointment, the actual cited mail and the copay amount", () => {
  const family = db.families.me;
  family.facts.speech = family.history.find((f) => f.source === "visit")!;
  family.sources.find((s) => s.id === "school")!.from = address;
  family.facts.copay!.amountUsd = 90;
  check({ speechSourced: false, iepSourced: false, copaySourced: false });
});

it("rejects altered fact text or a duplicate source even with correct source IDs", () => {
  const family = db.families.me;
  family.facts.iep!.text += " changed";
  family.sources.push(family.sources.find((s) => s.id === "bill")!);
  check({ iepSourced: false, copaySourced: false });
});

it("excludes the suspicious message from sources, facts and history", () => {
  const family = db.families.me;
  family.sources.push(samples.find((m) => m.id === "trap")!);
  check({ trapExcluded: false });
  family.sources.pop();
  family.history.push({ ...family.facts.therapy!, source: "trap" });
  check({ trapExcluded: false });
  family.history.pop();
  family.facts.therapy!.portal = "https://brightstep5.example/new";
  check({ trapExcluded: false });
});

it("does not default to another directory or disclose corrupt state", () => {
  run({ status: "missing_data_dir" }, "");
  fs.writeFileSync(path.join(config.dataDir, "db.json"), "private content");
  run({ status: "unreadable_state" });
});
