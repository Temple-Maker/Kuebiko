import fs from "node:fs";
import os from "node:os";
import { beforeEach, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import { read, update, now } from "@/lib/store";
import { handleCareText } from "@/lib/care/dialog";
import { handleInboundText } from "@/lib/inbound";
import { ingest } from "@/lib/family/record";
import mail from "@/lib/family/mail.json";
import { reviewLines } from "@/lib/care/clinic";
import { reviewCare, careHash } from "@/lib/care/workflow";
import { reserve } from "@/lib/agent/billing";
import {
  consumeApproval,
  decide,
  requestApproval,
} from "@/lib/trust/approvals";
import { clinic } from "@/lib/accounts";

beforeEach(async () => {
  const dir = config.dataDir;
  const temp = fs.mkdtempSync(os.tmpdir() + "/kuebiko-dialog-");
  config.dataDir = temp;
  process.env.FAMILY_OFFLINE = "1";
  for (const m of mail) await ingest(m, "me", false);
  return () => {
    config.dataDir = dir;
    fs.rmSync(temp, { recursive: true, force: true });
  };
});
function intake() {
  expect(handleCareText("Can you fill out a form?")).toMatch(/intake.*records/);
  expect(handleCareText("1")).toMatch(/notes/);
  const response = handleCareText("Please allow extra time");
  if (!response || typeof response === "string") throw Error("missing request");
  return response.request;
}
it("grounds notes and names in the family source and consumes the choice", () => {
  const care = intake();
  expect(care).toMatchObject({
    kind: "intake",
    child: "Maya Bell",
    parent: "Alex Bell",
    detail: "Please allow extra time",
  });
  expect(handleCareText("1")).toBeUndefined();
  expect(handleCareText("Request records")).toMatch(/Which records/);
  expect(handleCareText("skip")).toMatchObject({
    request: { kind: "records" },
  });
});
it("binds a stale slot reply and declines untracked providers", () => {
  expect(handleCareText("Book an appointment with Bright Steps")).toMatch(
    /Times are Pacific/,
  );
  const initial = read().careDialog?.slots?.[0];
  expect(initial).toBeTruthy();
  expect(handleCareText("1", "2000-01-01")).toMatch(/older/);
  expect(handleCareText("more")).toMatch(/Pacific/);
  expect(handleCareText("1")).toMatchObject({
    request: {
      kind: "book",
      slot: { id: expect.not.stringMatching(initial!.id) },
    },
  });
  expect(handleCareText("book a dentist appointment")).toMatch(
    /saved connection/,
  );
  expect(handleCareText("book an appointment Saturday")).toMatch(
    /No Bright Steps openings/,
  );
  expect(handleCareText("1")).toMatch(/Which time/);
  expect(handleCareText("book an appointment in the afternoon")).not.toContain(
    "AM Pacific",
  );
});
it("discards a choice instead of taking it as a new request", async () => {
  handleCareText("book an appointment");
  expect(await handleInboundText("no", "web")).toMatch(/cleared/);
  expect(read().careDialog).toBeUndefined();
  expect(read().runs).toHaveLength(0);
  expect(handleCareText("do my intake paperwork")).toMatch(/notes/);
  update((db) => {
    db.careDialog!.at = "2001-02-03";
  });
  expect(handleCareText("skip")).toMatch(/expired/);
  expect(read().careDialog).toBeUndefined();
});
it("honors conversational cancellations while choosing or preparing a request", async () => {
  handleCareText("Fill out an intake form");
  expect(read().careDialog?.stage).toBe("details");
  await handleInboundText("cancel the form", "web");
  expect(read().careDialog).toBeUndefined();
  expect(read().runs).toHaveLength(0);

  handleCareText("Book an appointment");
  const selection = handleCareText("1");
  if (!selection || typeof selection === "string") throw Error("missing slot");
  reserve("book-appointment", { care: selection.request });
  await handleInboundText("cancel it", "web");
  expect(read().runs[0].cancelRequested).toBe(true);
  expect(read().runs[0].careReceipt).toBeUndefined();
});
it("does not claim to cancel an appointment after confirmation", async () => {
  handleCareText("Book an appointment");
  const selection = handleCareText("1");
  if (!selection || typeof selection === "string") throw Error("missing slot");
  const { slot } = selection.request;
  reserve("book-appointment", { care: selection.request });
  update((db) => {
    const run = db.runs[0];
    run.status = "succeeded";
    run.endedAt = now();
    run.careReceipt = { kind: "book", slot, ref: "APT-TEST", at: now() };
  });
  const reply = await handleInboundText("Cancel the appointment", "web");
  expect(reply).not.toMatch(
    /\b(?:I(?:['’]ve| have)? |(?:appointment|visit|booking) (?:is |was |has been )?)(?:cancell?ed|removed|deleted)\b/i,
  );
  const appointments = String(handleCareText("appointments"));
  expect(appointments.split("\n")[0]).toContain("APT-TEST");
  expect(appointments).toContain("Dec 16");
  expect(appointments).not.toContain("next speech");
  expect(read().runs[0].cancelRequested).not.toBe(true);
});
it("uses the answer to a mixed form and booking request", async () => {
  await handleInboundText("Fill out a form and book an appointment", "web");
  const reply = await handleInboundText("appointment", "web");
  expect(reply).toMatch(/\d+:\d\d [AP]M/i);
  expect(read().careDialog?.stage).toBe("slot");
  expect(read().runs).toHaveLength(0);
});
it("keeps notes about a previous visit in the pending records request", () => {
  handleCareText("Request records");
  const detail = "I need the last visit notes";
  expect(handleCareText(detail)).toMatchObject({
    request: { kind: "records", detail },
  });
  expect(read().careDialog).toBeUndefined();
});
it("keeps the selected weekday when narrowing to an afternoon", () => {
  handleCareText("Book an appointment Friday");
  const reply = handleCareText("afternoon");
  if (reply && typeof reply !== "string") {
    expect(reply.request.kind).toBe("book");
    expect(reply.request.slot?.label).toMatch(/^Fri.* PM\b/);
    return;
  }
  const slots = read().careDialog?.slots ?? [];
  expect(slots.length).toBeGreaterThan(0);
  for (const slot of slots) expect(slot.label).toMatch(/^Fri.* PM\b/);
});
it("checks the complete form against the intended fields", () => {
  const care = intake();
  const page = {
    controls: [
      {
        label: "Submit form",
        type: "submit",
        ref: "f0",
        filled: false,
        checked: false,
      },
    ],
    text: reviewLines(care).join("\n"),
  };
  expect(reviewCare(page, care).careHash).toBe(careHash(care));
  expect(page.text).toContain(care.email.replace("@", " [at] "));
  expect(() =>
    reviewCare(
      {
        ...page,
        controls: [
          { ...page.controls[0], type: "a", label: "[email protected]" },
          ...page.controls,
        ],
      },
      care,
    ),
  ).toThrow();
  for (const text of [
    page.text.replace(" [at] ", " [at] other."),
    page.text.replace("Maya", "Other"),
    page.text.replace("extra", "less"),
    page.text.replace("$0", "$5"),
    page.text + "\nFee: $0.00",
  ])
    expect(() => reviewCare({ ...page, text }, care)).toThrow();
});
it("refuses to submit edited notes under an existing decision", async () => {
  const care = intake();
  const run = reserve("submit-form", { care });
  const input = {
    runId: run.id,
    payee: clinic,
    amountUsd: 0,
    action: care.kind,
    careHash: careHash(care),
    reason: "intake",
  };
  const ask = requestApproval(input, { waitMs: 1000, pollMs: 2 });
  const id = read().approvals[0].id;
  decide(id, true, "web");
  expect((await ask).status).toBe("approved");
  update((db) => {
    db.runs[0].care!.detail = "Changed details";
  });
  expect(consumeApproval(run.id, input, id)).toBeUndefined();
  expect(read().approvals[0].used).not.toBe(true);
});
it("stops a running request and refuses any later approval", async () => {
  const run = reserve("submit-form", { care: intake() });
  expect(await handleInboundText("stop", "photon", { sentAt: now() })).toMatch(
    /haven’t submitted/,
  );
  const input = {
    runId: run.id,
    payee: clinic,
    amountUsd: 0,
    action: "intake",
    careHash: careHash(run.care!),
    reason: "intake",
  };
  expect((await requestApproval(input, { waitMs: 1 })).status).toBe("denied");
  expect(read().runs[0].cancelRequested).toBe(true);
});

it("keeps the latest clinic question open after a delayed negative reply", async () => {
  handleCareText("book an appointment");
  const prior = read().careDialog;
  for (const text of [
    "no",
    "stop",
    "cancel it",
    "cancel the appointment",
    "1",
  ]) {
    await handleInboundText(text, "photon", { sentAt: "2001-01-01T00:00:00Z" });
    expect(read().careDialog).toEqual(prior);
  }
});
it("refines dates without treating an availability question as a choice", () => {
  handleCareText("Book an appointment on Friday");
  expect(handleCareText("What about Wednesday?")).toMatch(/Wed,/);
  expect(
    read().careDialog?.slots?.every((s) => s.label.startsWith("Wed,")),
  ).toBe(true);
  expect(read().runs).toHaveLength(0);
});

it("lets a parent refer to the visible slot in ordinary words", () => {
  const initial = handleCareText("Book an appointment with Bright Steps");
  expect(initial).not.toMatch(/reply with|text me|say “/i);
  const offered = read().careDialog?.slots?.[1];
  expect(offered).toBeDefined();
  expect(handleCareText("not the second one")).toMatch(/Which time/);
  expect(handleCareText("The second one works for us.")).toMatchObject({
    request: { kind: "book", slot: offered },
  });
});
it("understands form choices and agrees on a note before the final review", () => {
  expect(handleCareText("Fill out a form")).not.toMatch(/reply 1/i);
  expect(handleCareText("I’ll take the first one")).toMatch(/intake notes/);
  expect(handleCareText("Yes, please")).toMatchObject({
    request: { kind: "intake", detail: "Speech therapy intake" },
  });
  expect(read().approvals).toHaveLength(0);
});

it.each(["no thanks", "no, thank you", "not now", "nope!"])(
  "doesn't record %s as a clinic note",
  async (answer) => {
    handleCareText("Request records");
    expect(await handleInboundText(answer, "web")).toContain(
      "Nothing was submitted",
    );
    expect(read().careDialog).toBeUndefined();
    expect(read().runs).toHaveLength(0);
  },
);

it.each(["yes", "ok", "sure, please"])(
  "uses %s to prepare a suggested note with a separate review",
  async (answer) => {
    const runner = await import("@/lib/runner");
    const start = vi
      .spyOn(runner, "startRunInBackground")
      .mockResolvedValue({} as never);
    try {
      const question = await handleInboundText(
        "Fill out the Bright Steps intake form",
        "web",
      );
      expect(question).toContain("Speech therapy intake");
      expect(await handleInboundText(answer, "web")).toContain(
        "I’ll ask before I submit",
      );
      expect(start).toHaveBeenCalledTimes(1);
      expect(start.mock.calls[0][3]?.detail).toBe("Speech therapy intake");
      expect(read().approvals).toHaveLength(0);
    } finally {
      start.mockRestore();
    }
  },
);
