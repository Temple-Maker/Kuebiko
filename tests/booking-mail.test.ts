import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { clinic } from "@/lib/accounts";
import * as primitive from "@/lib/adapters/primitive";
import { booking, form } from "@/lib/care/types";
import { careHash } from "@/lib/care/workflow";
import { config } from "@/lib/config";
import { handleMailText as chat } from "@/lib/mailbox";
import { changeMailbox, mailbox } from "@/lib/mailbox/state";
import { update, type DB, type Run } from "@/lib/store";

const phone = { by: "photon" };
const request = () => chat("Email my booking confirmation", phone);
const send = () =>
  chat("send email", { ...phone, sentAt: new Date().toISOString() });
const address = "pilot@synthetic-inbox.primitive.email";
const reference = "APT-AB0123CDEF";
const time = "Mon, Dec 14 at 9:30 AM Pacific";
const when = (s: number) =>
  new Date(Date.UTC(2026, 11, 13, 20, 0, s)).toISOString();

beforeEach(() => {
  const { dataDir, primitive } = config;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-booking-mail-"));
  config.dataDir = tmp;
  config.primitive = {
    from: address,
    notifyTo: "unrelated@example.test",
    apiKey: "",
    webhookSecret: "",
    mock: true,
  };
  const network = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", network);
  return () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Object.assign(config, { dataDir, primitive });
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

// Keep the receipt, verification and approval consistent even for malformed
// references or empty labels, so each test exercises the intended check.
function addBooking(
  db: DB,
  { id = "current", ref = reference, label = time } = {},
) {
  const slot = {
    id: "2026-12-14-am",
    start: "2026-12-14T17:30:00.000Z",
    label,
  };
  const care = {
    kind: "book" as const,
    slot,
    child: "Maya Bell",
    parent: "Alex Bell",
    email: "private@example.test",
    detail: "Needs extra time",
  };
  const summary = `Booked ${care.child} for ${label}. Confirmation ${ref}.`;
  const run: Run = {
    id,
    userId: "me",
    scenario: db.scenarios.me,
    choreId: booking,
    status: "succeeded",
    startedAt: when(5),
    endedAt: when(15),
    care,
    careReceipt: { kind: "book", ref, slot: { ...slot }, at: when(13) },
    summary,
    steps: ["review", "asked", "approved", "verified"].map((tool, i) => ({
      tool,
      at: when([6, 7, 11, 14][i]),
      input: null,
      output: tool === "verified" ? summary : "",
    })),
  };
  db.runs.push(run);
  db.approvals.push({
    id: "approval-" + id,
    runId: id,
    payee: clinic,
    action: "book",
    amountUsd: 0,
    reason: "Book appointment",
    careHash: careHash(care),
    createdAt: when(6),
    expiresAt: when(35),
    decidedAt: when(11),
    usedAt: when(12),
    status: "approved",
    used: true,
    decidedBy: "photon",
  });
  return run;
}

it("previews only the booking time and reference and delivers once on the same channel", async () => {
  update(addBooking);
  const deliver = vi.spyOn(primitive, "deliverDraft");
  const preview = await request();
  const draft = mailbox().draft!;
  expect(draft).toMatchObject({
    sourceRunId: "current",
    address,
    mode: "local",
    channel: "photon",
  });
  expect(draft.body).toContain(time);
  expect(draft.body).toContain(reference);
  expect(draft.body).not.toMatch(/@|Maya|Alex|Bell|private|extra time/i);
  expect(preview).toContain(draft.body);
  expect(preview).toContain(address);
  await chat("yes", phone);
  await chat("send email", { by: "web" });
  await chat("send email", phone);
  expect(deliver).not.toHaveBeenCalled();
  expect(mailbox().inbox).toEqual([]);

  await Promise.all([send(), send()]);
  await send();
  expect(deliver).toHaveBeenCalledTimes(1);
  const { draft: pending, last, inbox } = mailbox();
  expect(pending).toBeUndefined();
  expect(last).toMatchObject({
    id: draft.id,
    sourceRunId: "current",
    status: "local",
  });
  expect(inbox).toHaveLength(1);
  expect(inbox[0]).toMatchObject({
    address,
    body: draft.body,
    subject: draft.subject,
  });
});

it("uses the latest booking for this user and scenario, ignoring unrelated runs", async () => {
  update((db) => {
    db.scenarios.me = 2;
    addBooking(db, { id: "first", ref: "APT-0000000001" });
    addBooking(db);
    addBooking(db, { id: "foreign", ref: "APT-0000000002" }).userId = "other";
    addBooking(db, { id: "old", ref: "APT-0000000003" }).scenario = 1;
    addBooking(db, { id: "form" }).choreId = form;
  });
  await request();
  expect(mailbox().draft).toMatchObject({
    sourceRunId: "current",
    body: expect.stringContaining(reference),
  });
});

it.each([
  "APT-012345678",
  "APT-01234567890",
  "APT-abcde01234",
  "APT-012345678G",
  "PAY-AB0123CDEF",
])("refuses an otherwise verified receipt with reference %s", async (ref) => {
  update((db) => addBooking(db, { ref }));
  await request();
  expect(mailbox().draft).toBeUndefined();
});

it.each(["", time + " for Maya Bell"])(
  "refuses an unsafe time label %j",
  async (label) => {
    update((db) => addBooking(db, { label }));
    await request();
    expect(mailbox().draft).toBeUndefined();
  },
);

const invalidations = Object.entries<(db: DB) => void>({
  "the scenario changed": (db) => {
    db.scenarios.me = 1;
  },
  "the latest booking failed": (db) => {
    addBooking(db, { id: "later" }).status = "failed";
  },
  "the booking has no end time": (db) => {
    delete db.runs[0].endedAt;
  },
  "cancellation was requested": (db) => {
    db.runs[0].cancelRequested = true;
  },
  "the receipt predates approval use": (db) => {
    db.runs[0].careReceipt!.at = when(11);
  },
  "the receipt postdates completion": (db) => {
    db.runs[0].careReceipt!.at = when(16);
  },
  "the approval belongs to another run": (db) => {
    db.approvals[0].runId = "other";
  },
  "the approval no longer matches": (db) => {
    db.runs[0].care!.detail = "Changed";
  },
  "the receipt slot changed": (db) => {
    db.runs[0].careReceipt!.slot!.label = "Different";
  },
  "the verified output changed": (db) => {
    db.runs[0].steps.at(-1)!.output = "Different";
  },
  "a new slot choice is pending": (db) => {
    db.careDialog = { id: "next", at: when(25), stage: "slot" };
  },
  "a new task choice is pending": (db) => {
    db.careDialog = { id: "next", at: when(25), stage: "task" };
  },
});

it.each(invalidations)("refuses to draft when %s", async (_, change) => {
  update(addBooking);
  update(change);
  expect(await request()).not.toContain(reference);
  expect(mailbox().draft).toBeUndefined();
});

it.each(invalidations)("rechecks before sending when %s", async (_, change) => {
  update(addBooking);
  expect(await request()).toContain(reference);
  update(change);
  await send();
  expect(mailbox().last).toBeUndefined();
  expect(mailbox().inbox).toEqual([]);
});

it("does not dispatch an edited booking draft", async () => {
  update(addBooking);
  expect(await request()).toContain(reference);
  changeMailbox((box) => {
    box.draft!.body += " Extra private notes.";
  });
  await send();
  expect(mailbox().last).toBeUndefined();
  expect(mailbox().inbox).toEqual([]);
});

it("refuses a draft after a different verified booking replaces its source", async () => {
  update(addBooking);
  expect(await request()).toContain(reference);
  update((db) => addBooking(db, { id: "new", ref: "APT-AB01234567" }));
  await send();
  expect(mailbox().last).toBeUndefined();
  expect(mailbox().inbox).toEqual([]);
});

it("keeps an ordinary note independent of booking validity", async () => {
  update(addBooking);
  await chat("Draft an email saying Thank you.", phone);
  expect(mailbox().draft).not.toHaveProperty("sourceRunId");
  update((db) => {
    db.scenarios.me = 1;
  });
  await send();
  const { last, inbox } = mailbox();
  expect(last).not.toHaveProperty("sourceRunId");
  expect(inbox.map((m) => m.body)).toEqual(["Thank you."]);
});
