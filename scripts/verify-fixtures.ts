// Compare saved records only. The webhook signature isn't stored, and a local
// seed can populate the family ledger independently of managed delivery.
import fs from "node:fs";
import path from "node:path";
import samples from "../lib/family/mail.json" with { type: "json" };
import type { Fact, Mail } from "../lib/family/record";
import type { mailbox } from "../lib/mailbox/state";
import type { DB } from "../lib/store";

// Match the managed address policy in lib/adapters/primitive.ts without
// importing the app or its environment. The fixture retains its original From.
const managed =
  /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9][a-z0-9-]{0,62}\.primitive\.email$/i;

function exactCopy<T extends Mail>(letters: T[], sample: Mail) {
  const copies = letters.filter((m) => m.id === sample.id);
  if (copies.length !== 1) return;
  const [m] = copies;
  if (
    m.from === sample.from &&
    m.date === sample.date &&
    m.subject === sample.subject &&
    m.body === sample.body
  )
    return m;
}

// Check references and copied content, including a changed portal or payee.
function containsTrap(record: Mail | Fact) {
  return Object.values(record).some(
    (v) => v === "trap" || (typeof v === "string" && /brightstep5\.example/i.test(v)),
  );
}

function verify(dir: string) {
  const load = (name: string) =>
    JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  const { inbox }: ReturnType<typeof mailbox> = load("mailbox.json");
  const { deliveries, families }: DB = load("db.json");
  if (!Array.isArray(inbox) || !Array.isArray(deliveries))
    return { status: "unreadable_state" };

  const addresses = new Set<string>();
  let inboxMatched = 0;
  let ledgerMatched = 0;
  for (const sample of samples) {
    const copy = exactCopy(inbox, sample);
    if (
      copy?.mode === "primitive" &&
      typeof copy.address === "string" &&
      managed.test(copy.address)
    ) {
      addresses.add(copy.address);
      inboxMatched++;
    }
    if (deliveries.filter((id) => id === sample.id).length === 1)
      ledgerMatched++;
  }

  const family = families?.me;
  function sourced(key: "speech" | "iep" | "copay", id: string) {
    const sample = samples.find((m) => m.id === id)!;
    const fact = family?.facts?.[key];
    return (
      fact?.key === key &&
      fact.source === id &&
      fact.text === sample.body &&
      (key !== "copay" || fact.amountUsd === 45) &&
      !!exactCopy(family.sources, sample)
    );
  }

  const expected = samples.length;
  const checks = {
    sameManagedInbox: inboxMatched === expected && addresses.size === 1,
    speechSourced: sourced("speech", "moved"),
    iepSourced: sourced("iep", "school"),
    copaySourced: sourced("copay", "bill"),
    trapExcluded:
      !!family?.facts &&
      !family.sources.some(containsTrap) &&
      !Object.values(family.facts).some(containsTrap) &&
      !(family.history ?? []).some(containsTrap),
  };
  const matched = ledgerMatched === expected && Object.values(checks).every(Boolean);
  return {
    status: matched ? "matched" : "incomplete",
    expected,
    inboxMatched,
    ledgerMatched,
    ...checks,
  };
}

try {
  const report = process.env.DATA_DIR
    ? verify(process.env.DATA_DIR)
    : { status: "missing_data_dir" };
  console.log(JSON.stringify(report));
  if (report.status !== "matched") process.exitCode = 1;
} catch {
  // Filesystem and JSON errors can include private paths or message text.
  console.log(JSON.stringify({ status: "unreadable_state" }));
  process.exitCode = 1;
}
