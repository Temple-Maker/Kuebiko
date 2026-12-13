import { expect, it, beforeEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { config } from "@/lib/config";
import { read } from "@/lib/store";
import { ingest, answer } from "@/lib/family/record";
import { lookupAccount } from "@/lib/accounts";
import { recordInboundEmail } from "@/lib/adapters/primitive";
import mail from "@/lib/family/mail.json";
beforeEach(() => {
  config.dataDir = fs.mkdtempSync(os.tmpdir() + "/kuebiko-mail-");
  process.env.FAMILY_OFFLINE = "1";
});
it("sources all current facts, replaces appointments and never follows a moved portal", async () => {
  expect(lookupAccount("Maya’s therapy")).toBeUndefined();
  for (const m of mail.slice(0, -1)) await ingest(m, "me", false);
  const family = read().families.me;
  expect(family.history[0].source).toBe("visit");
  expect(family.facts.speech?.source).toBe("moved");
  expect(
    Object.values(family.facts).every((f) =>
      family.sources.some((m) => m.id === f.source && m.date && m.from),
    ),
  ).toBe(true);
  expect(answer("what's coming up for Maya?")).toMatch(/4:30 PM.*Dec 17/);
  expect(answer("when is the IEP meeting?")).toContain("school, Dec 7");
  expect(answer("what do I owe?")).toContain("$45.00");
  expect(lookupAccount("Maya’s therapy")?.url).toBe(
    family.facts.therapy?.portal,
  );
  await ingest(mail.at(-1)!);
  await ingest(mail.at(-1)!);
  expect(read().families.me).toEqual(family);
  expect(read().messages).toHaveLength(1);
  expect(read().messages[0].text).toContain("suspicious");
  expect(read().runs).toHaveLength(0);
});
it("does not roll back reschedules from late mail", async () => {
  for (const m of [mail[10], mail[3]]) await ingest(m);
  expect(answer("appointment")).not.toContain("Dec 15");
});
it("never uses an email as a command or approval", async () => {
  await recordInboundEmail({
    event: "email.received",
    email: {
      id: "x",
      received_at: mail[1].date,
      headers: { from: mail[1].from, subject: "test" },
      parsed: { body_text: "yes abc123" },
    },
  });
  expect(read().approvals).toEqual([]);
  expect(read().runs).toEqual([]);
});

it("separates the single balance from the duplicate and cites each statement", async () => {
  for (const m of mail) await ingest(m, "me", false);
  const due = answer("What do I owe?")!;
  expect(due).toMatch(/One \$45.00 copay is due Dec 20.*Bright Steps, Dec 2/);
  expect(due).toMatch(/BS-105.*same visit.*Bright Steps, Dec 5/);
  expect(due.match(/\$45/g)).toHaveLength(1);
  expect(lookupAccount("pay Maya’s soccer fees")).toBeUndefined();
  expect(lookupAccount("pay Maya’s therapy bill")?.id).toBe("therapy");
  expect(lookupAccount("pay for therapy and electricity")).toBeUndefined();
  expect(answer("when is the IEP?")).toContain("Room 4");
  expect(answer("What’s coming up?")).toContain("by Dec 18");
});

it("retains the new source amount rather than quoting an old copay", async () => {
  await ingest(
    { ...mail[4], body: mail[4].body.replace("$45.00", "$52.50") },
    "me",
    false,
  );
  expect(answer("what is due?")).toMatch(/\$52.50/);
});
