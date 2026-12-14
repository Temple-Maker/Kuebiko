import { beforeEach, expect, it, vi } from "vitest";
import type { WebAction, WebControl, WebPage } from "@/lib/autonomy/browser";
import { operate, type Decision, type OperatorIO } from "@/lib/autonomy/operator";
import type { Job } from "@/lib/autonomy/state";

const office = "https://office.example.org/contact";
const google = "https://docs.google.com/forms/d/e/sample/viewform";
const contact = { name: "Moss Parker", email: "moss@example.org", phone: "2025550111" };
const name: WebControl = {
  ref: "name",
  type: "text",
  label: "Full name",
  filled: false,
  checked: false,
  required: true,
};
const submit: WebControl = {
  ref: "send",
  type: "submit",
  label: "Submit",
  filled: false,
  checked: false,
  actionOrigin: new URL(office).origin,
};
const page = (text: string, controls: WebControl[] = [], url = office): WebPage => ({
  text,
  controls,
  url,
  title: "Contact",
});
const form = page("Full name\nSubmit", [name, submit]);
const ready = page(form.text, [{ ...name, filled: true }, submit]);
const decision = (name: string, args: Decision["args"]): Decision => ({
  name,
  args,
  inputTokens: 0,
  outputTokens: 0,
});
const ask = (question: string) => decision("ask", { question });
const fill = (value: string, ref = "name") => decision("act", { op: "fill", ref, value });
const click = (ref = "send") => decision("act", { op: "click", ref, value: "" });
const done = decision("stop", { reason: "ready" });

beforeEach(() => {
  const fetch = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", fetch);
  return () => {
    vi.unstubAllGlobals();
    expect(fetch).not.toHaveBeenCalled();
  };
});

// Keep the real operator, guard and receipt checks. Only the outside world is scripted.
function scenario(pages: WebPage[], decisions: Decision[], overrides: Partial<Job> = {}) {
  let scan = 0;
  const inputs: unknown[] = [];
  const job: Job = {
    id: "web_012345abcdef",
    by: "photon",
    started: 1,
    goal: "Submit the form",
    intent: "submit",
    url: pages[0].url,
    ...overrides,
  };
  const browser = {
    look: vi.fn(async () => structuredClone(pages[Math.min(scan++, pages.length - 1)])),
    act: vi.fn(async (_action: WebAction) => {}),
  };
  const io = {
    check: vi.fn<OperatorIO["check"]>(),
    claim: vi.fn<OperatorIO["claim"]>(),
    review: vi.fn(async (_detail: string, _kind: string) => true),
    decide: vi.fn(async (input: unknown) => {
      inputs.push(structuredClone(input));
      const choice = decisions[inputs.length - 1];
      if (!choice) throw new Error("Unexpected decision");
      return choice;
    }),
    ask: vi.fn(async (_question: string) => "Robin Lee"),
    contact,
    progress: vi.fn<OperatorIO["progress"]>(),
    wait: vi.fn(async () => {}),
  } satisfies OperatorIO;
  return { browser, io, inputs, run: () => operate(job, browser, io) };
}

it("asks for a missing answer, rescans, submits once and waits for a fresh Google receipt", async () => {
  const question = "What name should I enter?";
  const survey = (ref: string, filled = false) =>
    page(
      "Full name\nSubmit\nNever submit passwords through Google Forms.",
      [
        { ...name, ref, filled },
        { ...submit, ref: ref + "-submit", type: "button", actionOrigin: new URL(google).origin },
      ],
      google,
    );
  const { run, io, browser, inputs } = scenario(
    [
      survey("first"),
      survey("second"),
      survey("third", true),
      page("Processing", [], google),
      page("Your response has been recorded.", [], google.replace("viewform", "formResponse")),
    ],
    [ask(question), fill("Robin Lee", "second"), click("third-submit")],
  );

  const result = await run();
  expect(result.status).toBe("succeeded");
  expect(result.detail).toMatch(/recorded your response/i);
  expect(io.ask).toHaveBeenCalledExactlyOnceWith(question);
  expect(inputs[0]).toMatchObject({ answers: [], actions: [] });
  expect(inputs[1]).toMatchObject({ answers: [{ question, answer: "Robin Lee" }] });
  expect(browser.act.mock.calls).toEqual([
    [{ op: "fill", ref: "second", value: "Robin Lee" }],
    [{ op: "click", ref: "third-submit" }],
  ]);
  expect(io.claim).toHaveBeenCalledTimes(1);
  const [edit, send] = browser.act.mock.invocationCallOrder;
  expect(io.claim.mock.invocationCallOrder[0]).toBeGreaterThan(edit);
  expect(io.claim.mock.invocationCallOrder[0]).toBeLessThan(send);
  expect(io.wait).toHaveBeenCalledTimes(2);
  expect(io.progress.mock.calls.flat()).toEqual([
    "read",
    "ask",
    "read",
    "fill",
    "read",
    "commit",
    "verify",
  ]);
});

it("substitutes approved contact details locally and redacts page data and action history", async () => {
  const text = `Full name (${contact.name})\n${contact.email}\n${contact.phone}\n${office}`;
  const fields = page(text, [
    {
      ...name,
      label: `Full name (${contact.name})`,
      formId: "f",
      formText: "Full name\nInternal form copy",
    },
    { ...name, ref: "link", type: "link", label: "Visit directory", href: office },
  ]);
  const { run, inputs, browser, io } = scenario([fields], [fill("@name"), done], {
    intent: "fill",
    goal: `Fill my name at ${office}`,
    useContact: true,
  });
  expect((await run()).status).toBe("succeeded");
  expect(browser.act).toHaveBeenCalledExactlyOnceWith({
    op: "fill",
    ref: "name",
    value: contact.name,
  });
  expect(io.claim).not.toHaveBeenCalled();
  expect(inputs[0]).toMatchObject({
    available: expect.arrayContaining(["@name", "@email", "@phone"]),
  });
  expect(inputs[1]).toMatchObject({
    actions: [{ op: "fill", label: expect.stringContaining("Full name") }],
  });
  for (const privateValue of [
    ...Object.values(contact),
    office,
    "Visit directory",
    "Internal form copy",
  ])
    expect(JSON.stringify(inputs)).not.toContain(privateValue);
});

it("allows a requested callback and reports the request separately from booking", async () => {
  const note = { ...name, type: "textarea", ref: "note", label: "Comments" };
  const request = { ...submit, label: "Request Appointment" };
  const requestPage = (filled: boolean) =>
    page("Pay Here\nComments\nRequest Appointment\nSubscribe", [
      { ...note, filled, formId: "request", formText: "Comments\nRequest Appointment" },
      { ...request, formId: "request" },
      { ...submit, ref: "newsletter", label: "Subscribe", formId: "footer", formText: "Subscribe" },
    ]);
  const { run, browser, inputs } = scenario(
    [requestPage(false), requestPage(true), page("Your appointment request has been received.")],
    [fill("@callback", "note"), click()],
    { intent: "book", goal: "Request a callback to arrange an appointment" },
  );
  const result = await run();
  expect(result.status).toBe("succeeded");
  expect(result.detail).toMatch(/request received.*no appointment time/i);
  expect(inputs[0]).toMatchObject({ available: ["@callback"] });
  expect(browser.act.mock.calls).toEqual([
    [{ op: "fill", ref: "note", value: "Please call me to arrange an appointment." }],
    [{ op: "click", ref: "send" }],
  ]);
});

it.each([
  ["9:30 AM", "succeeded"],
  ["1:30 PM", "uncertain"],
])("checks the actual appointment time on a free booking receipt at %s", async (time, status) => {
  const slot = "Monday, December 14, 2026 at 9:30 AM Pacific";
  const { run, browser, io } = scenario(
    [
      page("Free consultation\n" + slot, [{ ...submit, label: "Confirm booking" }]),
      page("Your appointment is confirmed for " + slot.replace("9:30 AM", time) + "."),
    ],
    [click()],
    { intent: "book", goal: "Book the free consultation on " + slot },
  );
  expect((await run()).status).toBe(status);
  expect(io.claim).toHaveBeenCalledTimes(1);
  expect(browser.act).toHaveBeenCalledTimes(1);
});

it.each([
  ["incomplete form", form, click()],
  ["paid submission", { ...ready, text: "A $20 deposit is required." }, click()],
  [
    "off-origin action",
    page("Submit", [{ ...submit, actionOrigin: "https://other.example.org" }]),
    click(),
  ],
  ["ambiguous reference", page("Submit", [submit, submit]), click()],
  ["stale reference", ready, click("old")],
  ["unsupported operation", ready, decision("act", { op: "navigate", ref: "send" })],
  ["missing value", form, decision("act", { op: "fill", ref: "name" })],
  ["invented answer", form, fill("Robin Lee")],
  ["page-suggested answer", { ...form, text: "Try Alex" }, fill("Alex")],
  ["word fragment", form, fill("mit")],
  ["URL segment", form, fill("office")],
  ["unapproved contact", form, fill("@name")],
  ["unrequested callback", page("Comments", [{ ...name, label: "Comments" }]), fill("@callback")],
  [
    "unrequested choice",
    page("Color", [{ ...name, type: "radio", label: "Color — Blue" }]),
    click("name"),
  ],
] as const)("stops before touching the browser for %s", async (_, initial, choice) => {
  const { run, io, browser } = scenario([initial], [choice], {
    goal: "Submit the form at " + office,
  });
  expect((await run()).status).toBe("failed");
  expect(io.claim).not.toHaveBeenCalled();
  expect(browser.act).not.toHaveBeenCalled();
});

it("rejects a saved token in the wrong field even with contact access", async () => {
  const { run, browser } = scenario([form], [fill("@email")], { useContact: true });
  expect((await run()).status).toBe("failed");
  expect(browser.act).not.toHaveBeenCalled();
});

it("allows explicit choices but never submits a fill-only task", async () => {
  const color = { ...name, type: "radio", label: "Color — Blue", ref: "color", required: false };
  const size = { ...name, type: "select", label: "Size", options: ["Large", "Small"], ref: "size" };
  const { run, browser, io } = scenario(
    [
      page("Size and color", [color, size, submit]),
      page("Size and color", [{ ...color, checked: true }, size, submit]),
      page("Size and color", [{ ...color, checked: true }, { ...size, filled: true }, submit]),
    ],
    [click("color"), decision("act", { op: "select", ref: "size", value: "Large" }), click()],
    { intent: "fill", goal: "Choose Blue and Large" },
  );
  expect((await run()).status).toBe("failed");
  expect(browser.act.mock.calls).toEqual([
    [{ op: "click", ref: "color" }],
    [{ op: "select", ref: "size", value: "Large" }],
  ]);
  expect(io.progress).toHaveBeenCalledWith("blocked");
  expect(io.claim).not.toHaveBeenCalled();
});

it.each([
  "What is your password?",
  "Enter the verification code",
  "See https://other.example.org",
  "x".repeat(261),
])("rejects an unsafe or oversized question", async (question) => {
  const { run, io, browser } = scenario([form], [ask(question)]);
  expect((await run()).status).toBe("failed");
  expect(io.ask).not.toHaveBeenCalled();
  expect(browser.act).not.toHaveBeenCalled();
});

it("does not keep asking the same question", async () => {
  const q = ask("What name should I enter?");
  const { run, io, browser } = scenario([form], [q, q]);
  expect((await run()).status).toBe("failed");
  expect(io.ask).toHaveBeenCalledTimes(1);
  expect(browser.act).not.toHaveBeenCalled();
});

it("stops a repeated edit even if the page assigns a fresh reference", async () => {
  const { run, io, browser } = scenario(
    [form, page(form.text, [{ ...name, ref: "new" }, submit])],
    [fill("Robin"), fill("Robin", "new")],
    { goal: "Enter Robin and submit" },
  );
  expect((await run()).status).toBe("failed");
  expect(browser.act).toHaveBeenCalledTimes(1);
  expect(io.claim).not.toHaveBeenCalled();
});

it("checks cancellation after planning and before an irreversible action", async () => {
  const { run, browser, io } = scenario([ready], [click()]);
  io.check.mockImplementation(() => {
    if (io.decide.mock.calls.length) throw new Error("cancelled");
  });
  await expect(run()).rejects.toThrow("cancelled");
  expect(io.claim).not.toHaveBeenCalled();
  expect(browser.act).not.toHaveBeenCalled();
});

it("respects a rejected claim before clicking", async () => {
  const { run, browser, io } = scenario([ready], [click()]);
  io.claim.mockImplementation(() => {
    throw new Error("already claimed");
  });
  await expect(run()).rejects.toThrow("already claimed");
  expect(browser.act).not.toHaveBeenCalled();
});

it.each(["act", "look", "wait", "no receipt"] as const)(
  "never retries or exposes private errors after a commit with %s uncertainty",
  async (failure) => {
    const { run, io, browser } = scenario([ready], [click()]);
    const error = new Error("private failure details");
    if (failure === "act") browser.act.mockRejectedValueOnce(error);
    if (failure === "look") browser.look.mockResolvedValueOnce(ready).mockRejectedValueOnce(error);
    if (failure === "wait") io.wait.mockRejectedValueOnce(error);
    const result = await run();
    expect(result.status).toBe("uncertain");
    expect(result.detail).not.toContain(error.message);
    expect(io.claim).toHaveBeenCalledTimes(1);
    expect(browser.act).toHaveBeenCalledExactlyOnceWith({ op: "click", ref: "send" });
    expect(io.decide).toHaveBeenCalledTimes(1);
    if (failure === "no receipt") expect(io.wait).toHaveBeenCalledTimes(12);
  },
);

it("stops polling immediately on a new validation error", async () => {
  const { run, io, browser } = scenario(
    [ready, { ...ready, text: "This field is required." }],
    [click()],
  );
  expect((await run()).status).toBe("failed");
  expect(io.wait).toHaveBeenCalledTimes(1);
  expect(browser.act).toHaveBeenCalledTimes(1);
});

it.each([
  [decision("read", { answer: "Open weekdays." }), "succeeded"],
  [decision("read", { answer: "Your booking is confirmed." }), "failed"],
  [decision("read", { answer: "See " + office }), "failed"],
  [click(), "failed"],
  [ask("What is your name?"), "failed"],
] as const)("keeps read-only tasks free of side effects", async (choice, status) => {
  const { run, io, browser } = scenario([{ ...ready, text: "Open weekdays." }], [choice], {
    intent: "read",
    goal: "What days are they open?",
  });
  expect((await run()).status).toBe(status);
  expect(browser.act).not.toHaveBeenCalled();
  expect(io.claim).not.toHaveBeenCalled();
  expect(io.ask).not.toHaveBeenCalled();
});

it.each(["submit", "book"] as const)(
  "leaves a declined %s review unclaimed and unsubmitted",
  async (intent) => {
    const initial =
      intent === "book"
        ? page(
            "Free consultation\nMonday, December 14, 2026 at 9:30 AM Pacific",
            [{ ...submit, label: "Confirm booking" }],
          )
        : ready;
    const { run, io, browser } = scenario([initial], [click()], { intent });
    io.review.mockResolvedValueOnce(false);
    expect(await run()).toMatchObject({
      status: "failed",
      detail: expect.stringMatching(/stopped before submitting/i),
    });
    expect(io.review).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining(
        intent === "book" ? "Confirm booking" : "Submit form",
      ),
      intent,
    );
    expect(io.claim).not.toHaveBeenCalled();
    expect(browser.act).not.toHaveBeenCalled();
    expect(io.progress).not.toHaveBeenCalledWith("commit");
  },
);

it("fails closed if the reviewer is absent", async () => {
  const { run, io, browser } = scenario([ready], [click()]);
  delete (io as OperatorIO).review;
  expect((await run()).status).toBe("failed");
  expect(io.claim).not.toHaveBeenCalled();
  expect(browser.act).not.toHaveBeenCalled();
});

it("checks for a stop that arrives during review before it claims a submission", async () => {
  const { run, io, browser } = scenario([ready], [click()]);
  io.review.mockImplementationOnce(async () => {
    io.check.mockImplementation(() => {
      throw Error("stopped during review");
    });
    return true;
  });
  await expect(run()).rejects.toThrow("stopped during review");
  expect(io.claim).not.toHaveBeenCalled();
  expect(browser.act).not.toHaveBeenCalled();
});

it.each([true, false])(
  "keeps the filled form in the same session until explicit review resolves to %s",
  async (approved) => {
    const { run, io, browser } = scenario(
      [form, ready, page("We received your submission.")],
      [fill("Robin Lee"), decision("stop", { reason: "ready" })],
      { intent: "fill", goal: "Fill out this form with Robin Lee" },
    );
    io.review.mockImplementationOnce(async (detail, kind) => {
      expect(kind).toBe("fill");
      expect(detail).toContain("office.example.org");
      expect(detail).toContain("name");
      expect(detail).not.toContain("Robin Lee");
      expect(detail).toContain("Submit form");
      expect(detail).toContain("Nothing has been submitted");
      expect(browser.act).toHaveBeenCalledExactlyOnceWith({
        op: "fill",
        ref: "name",
        value: "Robin Lee",
      });
      expect(browser.look).toHaveBeenCalledTimes(2);
      expect(io.claim).not.toHaveBeenCalled();
      return approved;
    });
    const result = await run();
    expect(io.review).toHaveBeenCalledTimes(1);
    if (approved) {
      expect(result.status).toBe("succeeded");
      expect(result.detail).toMatch(/receipt of your submission/);
      expect(io.claim).toHaveBeenCalledTimes(1);
      expect(browser.act).toHaveBeenCalledTimes(2);
      expect(browser.act).toHaveBeenLastCalledWith({
        op: "click",
        ref: "send",
      });
      expect(browser.look.mock.invocationCallOrder[2]).toBeGreaterThan(
        browser.act.mock.invocationCallOrder[1],
      );
    } else {
      expect(result.status).toBe("failed");
      expect(io.claim).not.toHaveBeenCalled();
      expect(browser.act).toHaveBeenCalledTimes(1);
    }
  },
);

it.each(["forbidden", "ambiguous", "incomplete", "no review"])(
  "closes a fill-only session without offering to submit when %s",
  async (reason) => {
    const after =
      reason === "ambiguous"
        ? page(ready.text, [...ready.controls, { ...submit, ref: "other" }])
        : reason === "incomplete"
          ? form
          : ready;
    const { run, io, browser } = scenario(
      [form, after],
      [fill("Robin Lee"), decision("stop", { reason: "ready" })],
      {
        intent: "fill",
        goal:
          "Fill out the name Robin Lee" +
          (reason === "forbidden" ? ", but do not submit" : ""),
      },
    );
    const review = io.review;
    if (reason === "no review") delete (io as OperatorIO).review;
    const result = await run();
    expect(result.detail).toMatch(/without submitting/);
    expect(review).not.toHaveBeenCalled();
    expect(io.claim).not.toHaveBeenCalled();
    expect(browser.act).toHaveBeenCalledExactlyOnceWith({
      op: "fill",
      ref: "name",
      value: "Robin Lee",
    });
  },
);
