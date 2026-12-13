import { expect, it } from "vitest";
import type { WebControl, WebPage } from "@/lib/autonomy/browser";
import { assessWebResult as assess } from "@/lib/autonomy/result";

const url = "https://office.example.org/appointments";
const google = "https://docs.google.com/forms/d/e/sample/viewform";
const action = (label: string): WebControl => ({
  ref: "current",
  type: "submit",
  label,
  checked: false,
  filled: false,
});
const page = (
  text: string,
  controls: WebControl[] = [],
  address = url,
): WebPage => ({ text, url: address, title: "Office", controls });
const request = action("Request Appointment");
const send = action("Submit");
const confirm = action("Confirm booking");
const survey = page("Survey\nLast name\nSubmit", [send], google);
const recorded = page(
  "Your response has been recorded.\nSubmit another response",
  [],
  google.replace("viewform", "formResponse"),
);
const contact = page("Request Appointment\nName", [request]);
const review = page(
  "Free visit\nMonday, December 14, 2026 at 9:30 AM Pacific",
  [confirm],
);

type Validation = NonNullable<WebPage["validation"]>;
function flagged(
  reason: Validation["reason"],
  fields: Validation["fields"],
  snapshot = contact,
): WebPage {
  // Match the browser's host-only property, absent from serialized snapshots.
  return Object.defineProperty({ ...snapshot }, "validation", {
    value: { reason, fields },
    enumerable: false,
  });
}

it("recognizes a new Google Forms receipt for the same form only", () => {
  const result = assess(survey, recorded, send, "submit");
  expect(result.status).toBe("succeeded");
  expect(result.detail).toMatch(/Google Forms recorded your response/i);
  for (const after of [
    { ...recorded, url: google.replace("sample", "other") },
    { ...recorded, url: google.replace("docs.google", "accounts.google") },
    { ...recorded, text: "You've already responded." },
    { ...recorded, text: "Thank you!" },
    { ...recorded, text: "Sign in to continue." },
    { ...recorded, text: "We received your request." },
  ])
    expect(assess(survey, after, send, "submit").status).toBe("uncertain");
});

it.each([
  "Thanks for contacting us! We will get in touch with you shortly.",
  "Your appointment request has been received. Our staff will call to confirm.",
  "We’ve received your request.\nAppointment confirmation pending.",
  "Thank you for requesting an appointment!",
  "Your message was sent successfully.",
])("reports a callback request separately from a confirmed booking", (text) => {
  const after = page(text, [{ ...request, type: "link", ref: "navigation" }]);
  for (const intent of ["book", "submit"] as const) {
    const result = assess(contact, after, request, intent);
    expect(result.status).toBe("succeeded");
    expect(result.detail).toMatch(/request received.*no appointment time/i);
    expect(result.detail).not.toMatch(/booked|booking confirmed/i);
  }
});

it("does not trust old, ambiguous or conflicting content", () => {
  const old = "We have received your request.";
  const echo = page("We have received your request!");
  expect(assess(page(old, [request]), echo, request, "book").status).toBe(
    "uncertain",
  );
  expect(
    assess(
      contact,
      page(old, [{ ...request, ref: "fresh" }]),
      request,
      "submit",
    ).status,
  ).toBe("uncertain");
  for (const text of [
    "Thanks!",
    "We will call you once you submit this form.",
    "Processing…",
    "When successful, the site will say: We have received your request.",
    "Your request was not submitted.\nWe have received your request.",
    "Booking confirmed for Dec 14, 2026 at 9:30 AM.",
  ])
    expect(assess(contact, page(text), request, "book").status).toBe(
      "uncertain",
    );
});

it.each([
  "This field is required.",
  "This is a required question.",
  "There was a problem with your submission. Please review the fields below.",
  "Please enter a valid email address.",
  "Your request was declined.",
  "That time is no longer available.",
])("identifies a new rejection or field error", (message) => {
  const after = page(message, [request]);
  expect(assess(contact, after, request, "book").status).toBe("failed");
  expect(assess(after, after, request, "book").status).toBe("uncertain");
});

it.each([
  ["name", "the name"],
  ["email", "the email address"],
  ["phone", "the phone number"],
  ["comments", "the comments"],
  ["sms", "SMS consent"],
] as const)(
  "uses a fixed description for a newly flagged %s field",
  (field, label) => {
    const after = flagged(
      "invalid",
      [field],
      page("Please enter a valid value. Taylor Smith, taylor@example.org", [
        request,
      ]),
    );
    expect(assess(contact, after, request, "submit")).toEqual({
      status: "failed",
      detail: `The site flagged ${label}. Please check the form.`,
    });
  },
);

it("names at most two distinct required fields without suggesting consent", () => {
  const after = flagged("required", [
    "sms",
    "sms",
    "phone",
    "name",
    "comments",
  ]);
  expect(assess(contact, after, request, "book")).toEqual({
    status: "failed",
    detail:
      "The site marked SMS consent and the phone number as required. Please review the form.",
  });
});

it("gives a next step for generic rejection, missing fields or human verification", () => {
  for (const [reason, pattern] of [
    ["rejected", /submission error.*check the form/i],
    ["invalid", /check the form/i],
    ["required", /required field.*review the form/i],
    ["verification", /human verification.*yourself/i],
  ] as const) {
    const result = assess(contact, flagged(reason, []), request, "submit");
    expect(result.status).toBe("failed");
    expect(result.detail).toMatch(pattern);
    expect(result.detail).not.toMatch(
      /submitted|sent|received|try again|captcha|bot/i,
    );
  }
});

it("ignores repeated, reordered or resolved warnings and reports just the new fields", () => {
  const before = flagged("invalid", ["phone", "email"]);
  for (const after of [
    flagged("invalid", ["email", "phone", "email"]),
    flagged("invalid", ["phone"]),
    contact,
  ])
    expect(assess(before, after, request, "submit").status).toBe("uncertain");
  const changed = flagged("invalid", ["phone", "comments"]);
  expect(assess(before, changed, request, "submit").detail).toBe(
    "The site flagged the comments. Please check the form.",
  );
});

it("distinguishes a changed warning from a repeated one", () => {
  const warning = flagged("verification", []);
  expect(assess(warning, warning, request, "submit").status).toBe("uncertain");
  const changed = assess(
    flagged("required", ["email"]),
    flagged("invalid", ["email"]),
    request,
    "submit",
  );
  expect(changed.status).toBe("failed");
  expect(changed.detail).toContain("email address");
  expect(changed.detail).not.toContain("required");
  expect(
    assess(warning, page("Request received."), request, "submit").status,
  ).toBe("succeeded");
});

it("keeps conflicting receipts, confirmations and form errors uncertain", () => {
  for (const [before, after, button, intent] of [
    [
      contact,
      flagged("invalid", ["email"], page("Request received.")),
      request,
      "submit",
    ],
    [survey, flagged("rejected", [], recorded), send, "submit"],
    [
      review,
      flagged(
        "verification",
        [],
        page("Booking confirmed for Dec 14, 2026 at 9:30 AM."),
      ),
      confirm,
      "book",
    ],
    [
      flagged("required", ["sms"]),
      flagged("required", ["sms"], page("Your request was received.")),
      request,
      "submit",
    ],
    [
      page("This field is required.", [request]),
      page("This field is required.\nRequest received."),
      request,
      "submit",
    ],
  ] as const) {
    const result = assess(before, after, button, intent);
    expect(result.status).toBe("uncertain");
    expect(result.detail).not.toMatch(/received|confirmed|recorded|flagged/i);
  }
});

it("does not trust field strings from the page or validation outside the original action", () => {
  const unsafe = flagged("invalid", [
    "__proto__",
    "person@example.org",
    "phone",
  ] as Validation["fields"]);
  expect(assess(contact, unsafe, request, "submit").detail).toBe(
    "The site flagged the phone number. Please check the form.",
  );
  const foreign = flagged(
    "required",
    ["email"],
    page("", [], "https://other.example.org"),
  );
  expect(assess(contact, foreign, request, "submit").status).toBe("uncertain");
  expect(
    assess(contact, unsafe, { ...request, ref: "stale" }, "submit").status,
  ).toBe("uncertain");
  expect(assess(contact, unsafe, request, "fill").status).toBe("uncertain");
});

it.each([
  "Your appointment is confirmed for Monday, December 14, 2026 at 9:30 AM Pacific.",
  "Booking confirmed!\nDate: Dec 14, 2026\nTime: 9:30 AM",
  "Your reservation has been confirmed.\n2026-12-14 09:30",
  "You are scheduled on 12/14/2026 at 9:30am.",
])("requires a new booking statement with its clock time and date", (text) => {
  const result = assess(review, page(text), confirm, "book");
  expect(result.status).toBe("succeeded");
  expect(result.detail).toMatch(/booking confirmed/i);
  expect(result.detail).not.toMatch(/Dec|2026|14|9:30/);
});

it.each([
  "Appointment confirmed",
  "Booking confirmed.\nOffice hours: Dec 14, 2026 at 9:30 AM",
  "Booking confirmed for December 14, 2026 at 1:30 PM.",
  "Booking confirmed for December 15, 2026 at 9:30 AM.",
  "Booking confirmed for December 14, 2026 at 9:30 AM Eastern.",
  "Booking confirmed for December 14, 2026 at 9:30 AM subject to approval.",
  "Booking confirmed for December 14, 2026 at 9:30 AM.\nWaitlisted",
  "Appointment not confirmed for December 14 at 9:30 AM",
  "Your request was received for December 14 at 9:30 AM",
  "We will confirm your booking on December 14 at 9:30 AM",
  "Booking confirmed for February 30, 2026 at 9:30 AM",
  "Appointment confirmed on December 14, 2026 at 25:00",
  "Booking confirmed for December 14 at 9:30 AM or December 15 at 9:30 AM.",
])(
  "doesn't claim a booking on inadequate or contradictory evidence",
  (text) => {
    expect(assess(review, page(text), confirm, "book").status).toBe(
      "uncertain",
    );
  },
);

it("returns only fixed wording and at most one labelled, masked reference", () => {
  const before = page("Contact us", [send]);
  const after = (line: string) =>
    page(
      "Your form was successfully submitted.\n" +
        line +
        "\nTaylor Smith · user@example.org · https://example.org/secret",
    );
  const result = assess(before, after("Reference: OFF-9B82A1"), send, "submit");
  expect(result).toEqual({
    status: "succeeded",
    detail:
      "The site confirmed receipt of your submission. Reference ending in 82A1.",
  });
  for (const line of [
    "Booking ID: OFF-9B82A1",
    "Reference: 86753091234",
    "Reference: OFF-9B82A1\nConfirmation number: OTHER-9876",
    "Reference: https://example.org/secret",
    "Reference: user@example.org",
    "Reference: SK-TEST1234",
    "Reference: 123-45-6789",
  ])
    expect(assess(before, after(line), send, "submit").detail).toBe(
      "The site confirmed receipt of your submission.",
    );
});

it("rejects foreign, insecure, local or mismatched origins and unrelated controls", () => {
  const reply = page("Request received.");
  for (const address of [
    "http://office.example.org",
    "https://other.example.org",
    "https://localhost",
    "https://127.0.0.1/",
    "https://person@office.example.org",
    "not a URL",
  ]) {
    expect(
      assess(contact, { ...reply, url: address }, request, "submit").status,
    ).toBe("uncertain");
  }
  expect(
    assess(
      { ...contact, url: "https://127.0.0.1/" },
      { ...reply, url: "https://127.0.0.1/" },
      request,
      "submit",
    ).status,
  ).toBe("uncertain");
  expect(
    assess(contact, reply, { ...request, ref: "old" }, "submit").status,
  ).toBe("uncertain");
  for (const intent of ["fill", "read"] as const)
    expect(assess(contact, reply, request, intent).status).toBe("uncertain");
});
