import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { WebControl, WebPage } from "@/lib/autonomy/browser";
import { guardWebAction } from "@/lib/autonomy/guard";
import { operate, type OperatorIO } from "@/lib/autonomy/operator";
import { pauseReason } from "@/lib/autonomy/preflight";

const url = "https://office.example.org/callback/";
const network = vi.fn();

beforeEach(() => {
  vi.stubGlobal("fetch", network.mockReset().mockRejectedValue(Error("offline")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  expect(network).not.toHaveBeenCalled();
});

function callbackPage(sms: Partial<WebControl> = {}): WebPage {
  const field = (ref: string, type: string, label: string): WebControl => ({
    ref,
    type,
    label,
    formId: "callback",
    actionOrigin: new URL(url).origin,
    checked: false,
    filled: false,
  });
  return {
    url,
    title: "Request an appointment",
    text: "Request a callback. Pay Here. Subscribe to our newsletter.",
    controls: [
      {
        ...field("name", "text", "Name"),
        required: true,
        formText: "Name Email Phone Additional comments SMS opt-in (Required) Request Appointment",
      },
      { ...field("email", "email", "Email"), required: true },
      { ...field("phone", "tel", "Phone"), required: true },
      field("notes", "textarea", "Additional comments"),
      {
        ...field("sms", "checkbox", "SMS opt-in (Required) — Send me text messages"),
        required: true,
        ...sms,
      },
      field("request", "submit", "REQUEST APPOINTMENT"),
      { ...field("other", "submit", "Subscribe"), formId: "newsletter", formText: "Newsletter" },
    ],
  };
}

function offline(page: WebPage) {
  const browser = {
    look: vi.fn(async () => page),
    act: vi.fn(async () => {
      throw Error("Unexpected browser action");
    }),
  };
  const io = {
    check: vi.fn(),
    claim: vi.fn(() => {
      throw Error("Unexpected submission claim");
    }),
    decide: vi.fn(async () => {
      throw Error("Unexpected planner call");
    }),
    ask: vi.fn(async () => {
      throw Error("Consent cannot be delegated");
    }),
    progress: vi.fn(),
    wait: vi.fn(async () => {}),
    contact: { name: "Synthetic Person", email: "test@example.org", phone: "2025550123" },
  } satisfies OperatorIO;
  return { browser, io };
}

it.each(["book", "submit"] as const)(
  "returns a user-facing question before any planning or %s action when SMS consent is required",
  async (intent) => {
    const page = callbackPage();
    const { browser, io } = offline(page);
    const job = {
      id: "web_0123456789ab",
      by: "photon",
      started: Date.now(),
      url,
      useContact: true,
      goal: "Request a callback. Leave text messages off.",
      intent,
    };
    const outcome = await operate(job, browser, io);
    expect(outcome.status).toBe("failed");
    expect(outcome.detail).toMatch(/SMS consent.*required.*unchecked.*before submitting/i);
    expect(outcome.detail).toMatch(/Would you like.*phone number.*call instead\?$/);
    expect(outcome.detail).not.toMatch(/Synthetic Person|test@example|2025550123/);
    expect(browser.look).toHaveBeenCalledOnce();
    expect(io.decide).not.toHaveBeenCalled();
    expect(io.ask).not.toHaveBeenCalled();
    expect(io.claim).not.toHaveBeenCalled();
    expect(browser.act).not.toHaveBeenCalled();
    expect(page.controls.find((c) => c.ref === "sms")?.checked).toBe(false);

    // Even with all the contact fields completed, neither click is allowed.
    for (const field of page.controls) {
      if (["name", "email", "phone"].includes(field.ref)) field.filled = true;
    }
    for (const ref of ["sms", "request"])
      expect(guardWebAction(page, { op: "click", ref }, intent)).toBe("blocked");
  },
);

it("does not confuse optional, already selected, or unrelated choices with missing SMS consent", () => {
  expect(pauseReason(callbackPage({ required: false }))).toBeUndefined();
  expect(pauseReason(callbackPage({ checked: true }))).toBeUndefined();
  expect(pauseReason(callbackPage({ label: "Preferred weekday" }))).toBeUndefined();
});

it("reports a sign-in requirement before making any decision about the form", async () => {
  const page = callbackPage();
  page.text = "Sign-in required. " + page.text;
  const { browser, io } = offline(page);
  const outcome = await operate(
    {
      id: "web_0123456789ab",
      by: "web",
      started: Date.now(),
      url,
      goal: "Request a callback",
      intent: "book",
    },
    browser,
    io,
  );
  expect(outcome.detail).toMatch(/requires sign-in/i);
  expect(io.decide).not.toHaveBeenCalled();
  expect(io.claim).not.toHaveBeenCalled();
  expect(browser.act).not.toHaveBeenCalled();
});
