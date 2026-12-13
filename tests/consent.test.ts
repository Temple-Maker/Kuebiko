import { beforeEach, expect, it, vi } from "vitest";
import type { WebAction, WebControl, WebPage } from "@/lib/autonomy/browser";
import { consentQuestion, makeOffer, performCallback, takeOffer } from "@/lib/autonomy/consent";
import type { OperatorIO } from "@/lib/autonomy/operator";
import type { DB, Message } from "@/lib/store";

const now = Date.parse("2026-12-13T21:00:00Z");
const owner = "paired-user";
const contact = { name: "Robin Lee", email: "robin@example.org", phone: "2025550111" };
const host = "sampleclinic.example.org";
const origin = "https://" + host;
const url = origin + "/physical-therapist-appointment/";
const privacy = origin + "/privacy-policy/";
const sms =
  "Opt-in: I consent to receive SMS text messages from Example Family Physical Therapy. Msg&data rates may apply. Reply STOP to opt out.";
const link = "Click here to read Privacy Policy";
const legend = sms + ' <a href="' + privacy + '">' + link + "</a> (Required)";
const formText = [
  "Name (Required)",
  "Name",
  "Email (Required)",
  "Phone (Required)",
  "Additional Comments",
  legend,
  sms + " " + link,
  "Request Appointment",
].join("\n");

// Preserve the duplicate name and clipped labels from the anonymized scan.
// Every scan has new references, including after the checkbox click.
function form(step = 0): WebPage {
  const control = (index: number, type: string, label: string, required = false): WebControl => ({
    ref: "scan" + step + "_" + index,
    type,
    label,
    required,
    actionOrigin: origin,
    formId: "form0",
    checked: index === 4 && step === 5,
    filled: index < 4 && index < step,
  });
  return {
    url,
    text: formText,
    title: "Request Appointment - Example Family Physical Therapy",
    controls: [
      { ...control(0, "text", "Name Name (Required)", true), formText },
      control(1, "email", "Email (Required)", true),
      control(2, "tel", "Phone (Required)", true),
      control(3, "textarea", "Additional Comments"),
      control(4, "checkbox", (sms + " Click here " + sms).slice(0, 268), true),
      { ...control(5, "link", legend.slice(0, 144) + " — " + link), href: privacy },
      control(6, "submit", "Request Appointment"),
    ],
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const fetch = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", fetch);
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    expect(fetch).not.toHaveBeenCalled();
  };
});

function proposal(newPatient?: boolean) {
  const result = makeOffer(form(), contact, undefined, newPatient);
  expect(result).toBeDefined();
  const row: Message = {
    id: "question",
    at: new Date(now - 1000).toISOString(),
    direction: "out",
    channel: "photon",
    text: result!.detail,
    callbackOffer: { ...result!.offer, owner },
    mocked: false,
    providerId: "receipt",
  };
  const db: DB = {
    scenarios: {},
    families: {},
    deliveries: [],
    users: [],
    sites: [],
    runs: [],
    approvals: [],
    lessons: [],
    messages: [row],
  };
  const answer = (yes = true) => takeOffer(db, row, owner, "decision", now, yes);
  return { db, row, answer };
}

it("offers one explicit, time-limited SMS opt-in without copying the saved contact", () => {
  const { row } = proposal();
  expect(row.text).toBe(consentQuestion(host));
  expect(row.text).toMatch(/SMS.*opt.in.*send.*callback/i);
  expect(row.text).toMatch(/rates may apply/i);
  expect(row.callbackOffer).toMatchObject({ url, expiresAt: now + 30 * 60_000 });
  expect(row.callbackOffer?.approvedBy).toBeUndefined();
  for (const value of Object.values(contact)) expect(JSON.stringify(row)).not.toContain(value);
});

it("refuses incomplete contact data, vague questions and prechecked consent", () => {
  for (const field of Object.keys(contact))
    expect(makeOffer(form(), { ...contact, [field]: " " })).toBeUndefined();
  expect(makeOffer(form(), contact, "May I proceed?")).toBeUndefined();
  expect(makeOffer(form(), contact, "Send the callback request?")).toBeUndefined();
  expect(makeOffer(form(), contact, "Allow SMS opt-in?")).toBeUndefined();
  const checked = form();
  checked.controls[4].checked = true;
  expect(makeOffer(checked, contact)).toBeUndefined();
});

it("binds an affirmative choice to the original row and consumes it exactly once", () => {
  const { db, row, answer } = proposal();
  expect(takeOffer(db, structuredClone(row), owner, "copy", now, true)).toBeUndefined();
  const approved = answer();
  expect(approved).toMatchObject({ closedAt: now, approvedBy: "decision", owner });
  expect(row.callbackOffer).toEqual(approved);
  expect(answer()).toBeUndefined();
  expect(takeOffer(db, row, owner, "another", now, false)).toBeUndefined();
  expect(row.callbackOffer?.approvedBy).toBe("decision");
});

it("keeps a decline closed even after another affirmative reply", async () => {
  const { answer } = proposal();
  const declined = answer(false)!;
  expect(declined.closedAt).toBe(now);
  expect(declined.approvedBy).toBeUndefined();
  expect(answer()).toBeUndefined();
  const { browser, io } = session();
  expect((await performCallback(declined, browser, io)).status).toBe("failed");
  expect(browser.look).not.toHaveBeenCalled();
  expect(browser.act).not.toHaveBeenCalled();
});

it.each([
  ["missing provider receipt", { providerId: undefined }],
  ["failed delivery", { failed: true }],
  ["mock delivery", { mocked: true }],
  ["unknown delivery", { mocked: undefined }],
  ["changed prompt", { text: "Send this instead?" }],
  ["incoming message", { direction: "in" }],
  ["other channel", { channel: "console" }],
  ["invalid question timestamp", { at: "bad timestamp" }],
  ["missing offer", { callbackOffer: undefined }],
] as const)("rejects a choice with %s", (_, patch) => {
  const { row, answer } = proposal();
  Object.assign(row, patch);
  expect(answer()).toBeUndefined();
  expect(row.callbackOffer?.closedAt).toBeUndefined();
});

it("rejects another owner, an older answer, and expiry at send or processing time", () => {
  const { db, row, answer } = proposal();
  const expires = row.callbackOffer!.expiresAt;
  expect(takeOffer(db, row, "someone-else", "id", now, true)).toBeUndefined();
  expect(takeOffer(db, row, owner, "id", Date.parse(row.at) - 1, true)).toBeUndefined();
  expect(takeOffer(db, row, owner, "id", expires, true)).toBeUndefined();
  vi.setSystemTime(expires);
  expect(answer()).toBeUndefined();
  expect(row.callbackOffer?.closedAt).toBeUndefined();
});

it("requires a nonblank answer ID and a recent provider timestamp at or before now", () => {
  const { db, row, answer } = proposal();
  row.at = new Date(now - 6 * 60_000).toISOString();
  for (const id of ["", "   "]) expect(takeOffer(db, row, owner, id, now, true)).toBeUndefined();
  for (const time of [now + 1, now - 5 * 60_000, Number.NaN])
    expect(takeOffer(db, row, owner, "answer", time, true)).toBeUndefined();
  expect(row.callbackOffer?.closedAt).toBeUndefined();
  expect(answer()?.approvedBy).toBe("decision");
});

it("never reopens a superseded offer when its replacement closes", () => {
  const { db, answer } = proposal();
  const next = proposal().row;
  next.id = "second";
  next.providerId = "second-receipt";
  db.messages.push(next);
  expect(answer()).toBeUndefined();
  expect(takeOffer(db, next, owner, "next-answer", now, false)).toBeDefined();
  expect(answer()).toBeUndefined();
});

const receipt = (text: string): WebPage => ({ url, text, title: "Office", controls: [] });
const received = receipt("Your appointment request has been received.");

function session(after: WebPage[] = [received]) {
  const pages = Array.from({ length: 6 }, (_, step) => form(step));
  let scan = 0;
  const browser = {
    look: vi.fn(async () => {
      const step = scan++;
      return pages[step] ?? after[Math.min(step - pages.length, after.length - 1)];
    }),
    act: vi.fn(async (_action: WebAction) => {}),
  };
  const io = {
    check: vi.fn<OperatorIO["check"]>(),
    claim: vi.fn<OperatorIO["claim"]>(),
    decide: vi.fn<OperatorIO["decide"]>().mockRejectedValue(new Error("no planner")),
    ask: vi.fn<OperatorIO["ask"]>().mockRejectedValue(new Error("no chat")),
    contact: { ...contact },
    progress: vi.fn<OperatorIO["progress"]>(),
    wait: vi.fn(async () => {}),
  } satisfies OperatorIO;
  return { browser, io, pages };
}

it("fills exactly four fields, checks SMS separately, then claims once and verifies a new receipt", async () => {
  const approved = proposal().answer()!;
  const { browser, io } = session([receipt("Processing"), received]);
  const result = await performCallback(approved, browser, io);
  expect(browser.act.mock.calls.map(([a]) => a)).toEqual([
    { op: "fill", ref: "scan0_0", value: contact.name },
    { op: "fill", ref: "scan1_1", value: contact.email },
    { op: "fill", ref: "scan2_2", value: contact.phone },
    { op: "fill", ref: "scan3_3", value: "Please call me to arrange an appointment." },
    { op: "click", ref: "scan4_4" },
    { op: "click", ref: "scan5_6" },
  ]);
  expect(io.claim).toHaveBeenCalledTimes(1);
  const [claim] = io.claim.mock.invocationCallOrder;
  expect(claim).toBeGreaterThan(browser.act.mock.invocationCallOrder[4]);
  expect(claim).toBeLessThan(browser.act.mock.invocationCallOrder[5]);
  expect(io.wait).toHaveBeenCalledTimes(2);
  expect(io.decide).not.toHaveBeenCalled();
  expect(io.ask).not.toHaveBeenCalled();
  expect(result.status).toBe("succeeded");
  expect(result.detail).toMatch(/request received.*no appointment time/i);
  for (const value of Object.values(contact)) expect(result.detail).not.toContain(value);
});

it("includes the new-patient statement only when explicitly captured in the offer", async () => {
  const { row, answer } = proposal(true);
  expect(row.callbackOffer?.newPatient).toBe(true);
  const approved = answer()!;
  expect(approved.newPatient).toBe(true);
  const { browser, io } = session();
  expect((await performCallback(approved, browser, io)).status).toBe("succeeded");
  expect(browser.act).toHaveBeenNthCalledWith(4, {
    op: "fill",
    ref: "scan3_3",
    value: "I am a new patient. Please call me to arrange an appointment.",
  });
});

it.each(["name", "email", "phone"] as const)(
  "does nothing after a saved %s change",
  async (field) => {
    const approved = proposal().answer()!;
    const { browser, io } = session();
    io.contact[field] += "2";
    expect((await performCallback(approved, browser, io)).status).toBe("failed");
    expect(browser.look).not.toHaveBeenCalled();
    expect(browser.act).not.toHaveBeenCalled();
    expect(io.claim).not.toHaveBeenCalled();
  },
);

it.each([1, 4, 5])("checks for a changed contact again after action %i", async (step) => {
  const approved = proposal().answer()!;
  const { browser, io } = session();
  browser.act.mockImplementation(async () => {
    if (browser.act.mock.calls.length === step) io.contact.phone = "2025550112";
  });
  expect((await performCallback(approved, browser, io)).status).toBe("failed");
  expect(browser.act).toHaveBeenCalledTimes(step);
  expect(io.claim).not.toHaveBeenCalled();
});

it.each(["owner", "approvedBy", "closedAt"] as const)(
  "refuses a grant missing %s",
  async (field) => {
    const approved = proposal().answer()!;
    delete approved[field];
    const { browser, io } = session();
    expect((await performCallback(approved, browser, io)).status).toBe("failed");
    expect(browser.act).not.toHaveBeenCalled();
  },
);

const drift: [string, number, (p: WebPage) => void][] = [
  [
    "new destination",
    0,
    (p) => {
      p.url = origin + "/other";
    },
  ],
  [
    "changed title",
    0,
    (p) => {
      p.title += " Update";
    },
  ],
  [
    "prefilled contact",
    0,
    (p) => {
      p.controls[0].filled = true;
    },
  ],
  [
    "lost previous edit",
    1,
    (p) => {
      p.controls[0].filled = false;
    },
  ],
  [
    "changed receiver",
    2,
    (p) => {
      p.controls[6].actionOrigin = "https://other.example.org";
    },
  ],
  [
    "unexpected checked box",
    3,
    (p) => {
      p.controls[4].checked = true;
    },
  ],
  [
    "new disclosure",
    4,
    (p) => {
      p.controls[0].formText += "\nMarketing messages";
    },
  ],
  [
    "different consent",
    4,
    (p) => {
      p.controls[4].label = "I accept the terms";
    },
  ],
  [
    "unchecked SMS box",
    5,
    (p) => {
      p.controls[4].checked = false;
    },
  ],
  [
    "extra field",
    5,
    (p) => {
      p.controls.push({ ...p.controls[1], ref: "another" });
    },
  ],
  [
    "changed form after consent",
    5,
    (p) => {
      p.controls.forEach((c) => {
        c.formId = "new";
      });
    },
  ],
];
it.each(drift)("stops at the first scan with %s", async (_, step, change) => {
  const approved = proposal().answer()!;
  const { pages, browser, io } = session();
  change(pages[step]);
  expect((await performCallback(approved, browser, io)).status).toBe("failed");
  expect(browser.act).toHaveBeenCalledTimes(step);
  expect(io.claim).not.toHaveBeenCalled();
});

it("rechecks expiry between checking the box and committing", async () => {
  const approved = proposal().answer()!;
  const { browser, io } = session();
  browser.act.mockImplementation(async (a) => {
    if (a.ref === "scan4_4") vi.setSystemTime(approved.expiresAt);
  });
  expect((await performCallback(approved, browser, io)).status).toBe("failed");
  expect(browser.act).toHaveBeenCalledTimes(5);
  expect(io.claim).not.toHaveBeenCalled();
});

it("respects a rejected one-time claim even after getting permission", async () => {
  const approved = proposal().answer()!;
  const { browser, io } = session();
  io.claim.mockImplementation(() => {
    throw new Error("already claimed");
  });
  await expect(performCallback(approved, browser, io)).rejects.toThrow("already claimed");
  expect(browser.act).toHaveBeenCalledTimes(5);
  expect(io.wait).not.toHaveBeenCalled();
});

it.each([
  ["validation error", receipt("This field is required."), "failed"],
  ["no receipt", receipt("Thanks!"), "uncertain"],
  ["off-site receipt", { ...received, url: "https://other.example.org/" }, "uncertain"],
  ["lost connection", received, "uncertain"],
] as const)("never resubmits after a %s", async (problem, page, status) => {
  const approved = proposal().answer()!;
  const { browser, io } = session([page]);
  if (problem === "lost connection")
    browser.act.mockImplementation(async (a) => {
      if (a.ref === "scan5_6") throw new Error(contact.email);
    });
  const result = await performCallback(approved, browser, io);
  expect(result.status).toBe(status);
  expect(result.detail).not.toContain(contact.email);
  expect(io.claim).toHaveBeenCalledTimes(1);
  expect(browser.act).toHaveBeenCalledTimes(6);
});
