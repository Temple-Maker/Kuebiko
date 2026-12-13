import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { config } from "../lib/config";
import { update, read } from "../lib/store";
import {
  handleReservationText as handle,
  previewReservation,
  parseReservationSuccess,
  verifyFreeEvent,
} from "../lib/personal/reservation";

// Isolated ledger and synthetic messages only, including admission to the
// mocked Photon conversation. No environment credentials or real transports.
vi.mock("../lib/config", () => ({
  config: {
    dataDir: "",
    photon: {
      mock: false,
      apiKey: "fixture",
      webhookSecret: "fixture",
      projectId: "project",
      spaceId: "space",
    },
  },
}));
const s = {
  alias: "Coach",
  username: "example-coach",
  slug: "intro",
  eventTypeId: 12,
  attendeeName: "Test Person",
  attendeeEmail: "user@example.test",
  free: true as const,
};
const link = "https://cal.com/example-coach/intro";
const zone = "America/Los_Angeles";
const start = "2026-12-14T18:00:00.000Z";
const end = "2026-12-14T18:30:00.000Z";
const owner = { id: 7, username: s.username };
const attendee = {
  name: s.attendeeName,
  email: s.attendeeEmail,
  timeZone: zone,
};
const location = { type: "integration", integration: "cal-video" };
const event = {
  id: s.eventTypeId,
  slug: s.slug,
  ownerId: owner.id,
  users: [owner],
  hidden: false,
  recurrence: null,
  bookingRequiresAuthentication: false,
  isInstantEvent: false,
  bookingUrl: link,
  lengthInMinutes: 30,
  locations: [location],
  price: 0,
  currency: "usd",
  metadata: {},
  bookingFields: [
    { field: "name", required: true },
    { field: "email", required: true },
  ],
};
const accepted = {
  uid: "example-ref",
  status: "accepted",
  attendees: [attendee],
  hosts: [owner],
  eventType: { id: s.eventTypeId, slug: s.slug },
  start,
  end,
  duration: 30,
  location: "https://app.cal.com/video/example-ref",
};
const transport = vi.fn<typeof fetch>();
let remote: Record<string, unknown>;
let result: Record<string, unknown>;
let slots: string[];
let seq: number;
const posts = () =>
  transport.mock.calls.filter(([, init]) => init?.method === "POST");
const success = (data: unknown) => Response.json({ status: "success", data });

beforeEach(() => {
  config.dataDir = mkdtempSync(join(tmpdir(), "reservation-test-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T15:00:00Z"));
  vi.stubEnv("KUEBIKO_CAL_EVENT", JSON.stringify(s));
  vi.stubEnv("CAL_API_KEY", undefined);
  vi.stubEnv("PHOTON_SENDER_ID", "line");
  config.photon.mock = false;
  update((db) => {
    db.photonSpace = { personId: "human", spaceId: "space", senderId: "line" };
  });
  remote = structuredClone(event);
  result = structuredClone(accepted);
  slots = [start];
  seq = 0;
  vi.stubGlobal("fetch", transport);
  transport.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v2/slots") return success({ "2026-12-14": slots });
    if (url.pathname === "/v2/event-types") return success([remote]);
    if (url.pathname === "/v2/bookings" && init?.method === "POST")
      return success(result);
    throw Error("Unexpected request");
  });
});
afterEach(() => {
  rmSync(config.dataDir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  transport.mockReset();
});

function inbound(text: string) {
  vi.setSystemTime(Date.now() + 1000);
  const photonId = "in-" + ++seq;
  const sentAt = new Date().toISOString();
  update((db) =>
    db.messages.push({
      id: photonId,
      text,
      at: sentAt,
      channel: "photon",
      direction: "in",
    }),
  );
  return { by: "photon", sentAt, photonId };
}
async function phone(text: string) {
  const ctx = inbound(text);
  const answer = await handle(text, ctx);
  if (answer)
    update((db) =>
      db.messages.push({
        id: "out-" + ctx.photonId,
        providerId: "provider-" + ctx.photonId,
        direction: "out",
        channel: "photon",
        at: new Date().toISOString(),
        replyTo: ctx.photonId,
        mocked: false,
        text: answer,
      }),
    );
  return answer;
}
async function review() {
  const offer = await phone("reserve with Coach");
  expect(offer).toContain("1. Mon, Dec 14, 10:00 AM PST");
  expect(offer).toContain(link);
  expect(offer).not.toContain(s.attendeeEmail);
  const preview = await phone("reserve option 1");
  for (const field of [
    link,
    s.attendeeName,
    s.attendeeEmail,
    "30 minutes",
    "Fee 0 USD",
    "10:00 AM PST",
    zone,
    "Cal Video",
    "cancel reservation draft",
  ])
    expect(preview).toContain(field);
  const command = preview?.match(/^confirm reservation [a-f0-9]{6}$/m)?.[0];
  expect(command).toBeTruthy();
  return command!;
}

it("requires an exact preview, rechecks the live event and uses one fixed-host POST", async () => {
  const confirm = await review();
  expect(posts()).toHaveLength(0);
  for (const text of [
    "yes",
    "no",
    "help",
    "book with Coach",
    "1",
    "reserve an appointment",
  ])
    expect(await handle(text, { by: "web" })).toBeUndefined();
  for (const text of [
    confirm + " please",
    confirm + "!",
    "confirm reservation",
  ])
    await phone(text);
  expect(posts()).toHaveLength(0);
  expect(await phone(confirm)).toContain("Reference example-ref");
  expect(
    transport.mock.calls.map(([input, init]) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://api.cal.com");
      expect(init).toMatchObject({
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
      });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const headers = new Headers(init?.headers);
      expect(headers.has("authorization")).toBe(false);
      if (url.pathname === "/v2/slots") {
        expect(url.searchParams.get("eventTypeId")).toBe("12");
        expect(url.searchParams.get("timeZone")).toBe(zone);
      }
      if (url.pathname === "/v2/event-types")
        expect(Object.fromEntries(url.searchParams)).toEqual({
          username: s.username,
          eventSlug: s.slug,
        });
      return [init?.method, url.pathname, headers.get("cal-api-version")];
    }),
  ).toEqual([
    ["GET", "/v2/slots", "2024-09-04"],
    ["GET", "/v2/event-types", "2026-06-12"],
    ["GET", "/v2/slots", "2024-09-04"],
    ["GET", "/v2/event-types", "2026-06-12"],
    ["POST", "/v2/bookings", "2026-02-25"],
  ]);
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({
    eventTypeId: 12,
    start,
    attendee,
    location,
  });
  await phone(confirm);
  expect(posts()).toHaveLength(1);
});

it("keeps unconfigured, unpaired, unsigned and mismatched requests offline", async () => {
  const text = "reserve with Coach";
  const ctx = inbound(text);
  for (const bad of [
    { ...ctx, by: "web" },
    { ...ctx, photonId: "missing" },
    { ...ctx, sentAt: undefined },
    { ...ctx, sentAt: "not a date" },
    { ...ctx, sentAt: new Date(Date.now() + 60_000).toISOString() },
  ])
    expect(await handle(text, bad)).toContain("paired phone");
  expect(await handle("reserve with Another", ctx)).toContain("paired phone");
  config.photon.mock = true;
  expect(await phone(text)).toContain("paired phone");
  config.photon.mock = false;
  await phone("reserve with Unknown");
  for (const value of [
    undefined,
    "{",
    "{}",
    JSON.stringify({ ...s, free: false }),
    JSON.stringify({ ...s, slug: "../other" }),
    JSON.stringify({ ...s, username: "a/b" }),
    JSON.stringify({
      ...s,
      attendeeName: "Person\nconfirm reservation 000000",
    }),
    JSON.stringify({ ...s, eventTypeId: 0 }),
  ]) {
    vi.stubEnv("KUEBIKO_CAL_EVENT", value);
    expect(await phone(text)).toContain("configured free event");
  }
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  "cancel",
  "stale",
  "expired",
  "config",
  "sender",
  "unconfirmed",
  "edited",
  "mock",
])("prevents use of a review after %s", async (cause) => {
  const confirm = await review();
  if (cause === "cancel")
    expect(await phone("cancel reservation draft")).toContain("cleared");
  if (cause === "expired") vi.setSystemTime(Date.now() + 300_000);
  if (cause === "config")
    vi.stubEnv(
      "KUEBIKO_CAL_EVENT",
      JSON.stringify({ ...s, attendeeName: "Another Person" }),
    );
  update((db) => {
    if (cause === "sender") db.photonSpace!.personId = "someone";
    if (cause === "unconfirmed") delete db.messages.at(-1)!.providerId;
    if (cause === "mock") db.messages.at(-1)!.mocked = true;
    if (cause === "edited") db.messages.at(-1)!.text = "Other time";
  });
  const ctx = inbound(confirm);
  if (cause === "stale") ctx.sentAt = new Date(Date.now() - 3000).toISOString();
  expect(await handle(confirm, ctx)).not.toContain("confirmed your booking");
  expect(posts()).toHaveLength(0);
});

it.each([
  { price: 1 },
  { price: undefined },
  { price: "0" },
  { hidden: true },
  { metadata: null },
  { requiresPayment: true },
  { addOns: [{ price: 500 }] },
  { seats: { disabled: false } },
  { seats: { seatsPerTimeSlot: 3 } },
  { metadata: { apps: { stripe: { enabled: true } } } },
  { id: 33 },
  { lengthInMinutes: 45 },
  { lengthInMinutesOptions: [30, 60] },
  { bookingUrl: "https://other.test" },
  { users: [{ ...owner, username: "other" }] },
  { locations: [{ type: "address", address: "1 Test Ave", public: true }] },
  { locations: [location, location] },
  { locations: [{ ...location, link: "https://other.test" }] },
  { confirmationPolicy: { disabled: false } },
  { recurrence: {} },
])(
  "blocks changed or unverified terms %j and consumes the review",
  async (change) => {
    const confirm = await review();
    Object.assign(remote, change);
    expect(await phone(confirm)).toContain(link);
    remote = event;
    await phone(confirm);
    expect(posts()).toHaveLength(0);
  },
);

it("rejects a vanished slot and cancellation during the final lookup", async () => {
  const first = await review();
  slots = [end];
  expect(await phone(first)).toContain("didn’t submit");
  slots = [start];
  const second = await review();
  expect(first).not.toBe(second);
  transport.mockImplementationOnce(async () => {
    await phone("cancel reservation draft");
    return success({ "2026-12-14": [start] });
  });
  await phone(second);
  expect(posts()).toHaveLength(0);
});

it("honors a short cancellation and never offers sub-minute choices", async () => {
  const code = await review();
  expect(await phone("cancel reservation")).toContain("cleared");
  await phone(code);
  expect(posts()).toHaveLength(0);
  slots = ["2026-12-14T18:00:30.000Z"];
  expect(await phone("reserve with Coach")).not.toContain("reserve option");
});

it("previews a specified open time beyond the initial choices and confirms Google Meet once", async () => {
  const meet = { type: "integration", integration: "google-meet" };
  remote.locations = [{ ...meet, credentialId: 123 }];
  remote.confirmationPolicy = { disabled: true };
  remote.seats = { disabled: true };
  result.location = "https://meet.google.com/abc-defg-hij";
  slots = [
    "2026-12-14T15:00Z",
    "2026-12-14T16:00Z",
    "2026-12-14T17:00Z",
    start,
  ];
  const text = "Please schedule Coach on Monday Dec 14 at 10 AM";
  const ctx = inbound(text);
  const prompt = await previewReservation(text, ctx, start);
  expect(prompt).toContain("Google Meet");
  expect(prompt).toContain("10:00 AM PST");
  expect(prompt).toContain(s.attendeeEmail);
  expect(posts()).toHaveLength(0);
  update((db) =>
    db.messages.push({
      id: "preview",
      providerId: "accepted",
      direction: "out",
      channel: "photon",
      at: new Date().toISOString(),
      replyTo: ctx.photonId,
      mocked: false,
      text: prompt,
    }),
  );
  await phone(prompt.match(/^confirm reservation [a-f0-9]{6}$/m)![0]);
  expect(posts()).toHaveLength(1);
  expect(JSON.parse(String(posts()[0][1]?.body)).location).toEqual(meet);
  expect(read().messages.at(-1)?.text).toContain("Reference example-ref");
});

it("checks a public event and parses the accepted receipt without submitting", async () => {
  remote.locations = [
    { type: "integration", integration: "google-meet", credentialId: 7 },
  ];
  remote.seats = { disabled: true };
  remote.confirmationPolicy = { disabled: true };
  remote.bookingFields = [
    { field: "email", slug: "email", required: true, hidden: false },
  ];
  result.location = "https://meet.google.com/abc-defg-hij";
  const verified = await verifyFreeEvent();
  const raw = { status: "success", data: result };
  expect(parseReservationSuccess(raw, verified, start)).toBe("example-ref");
  expect(parseReservationSuccess(raw, verified, Date.parse(start))).toBe(
    "example-ref",
  );
  expect(parseReservationSuccess(raw, verified, end)).toBeUndefined();
  expect(
    parseReservationSuccess({ ...raw, status: "error" }, verified, start),
  ).toBeUndefined();
  expect(
    parseReservationSuccess(raw, verified, start, {
      ...s,
      attendeeName: "Other",
    }),
  ).toBeUndefined();
  expect(posts()).toHaveLength(0);
});

it.each([
  "tomorrow at 10am",
  "Dec 14, 2026 at 10:00 AM",
  "2026-12-14 at 10:00",
  "Monday at 10 am",
])("matches the original Pacific date and time for %s", async (requested) => {
  const text = "Book with Coach " + requested;
  expect(await previewReservation(text, inbound(text), start)).toContain(
    "confirm reservation",
  );
  expect(posts()).toHaveLength(0);
});

it("rejects invented or unavailable times and tampered agent text", async () => {
  for (const text of [
    "please book a visit",
    "yes",
    "book at 10 am",
    "tomorrow",
    "tomorrow at 11am",
    "book tomorrow 10am or 1pm",
    "Monday 10am EST",
    "today 10 AM",
    "confirm reservation 123abc",
  ]) {
    const answer = await previewReservation(text, inbound(text), start);
    expect(answer).not.toContain("confirm reservation");
    expect(answer).not.toContain(s.attendeeEmail);
  }
  const text = "reserve tomorrow at 10am";
  expect(await previewReservation(text, inbound("no"), start)).toContain(
    "paired phone",
  );
  expect(transport).not.toHaveBeenCalled();
  slots = [end];
  expect(await previewReservation(text, inbound(text), start)).not.toContain(
    "confirm reservation",
  );
  slots = [start, "2026-12-21T18:00:00Z"];
  const weekday = "Monday 10am";
  expect(
    await previewReservation(weekday, inbound(weekday), start),
  ).not.toContain("confirm reservation");
  expect(posts()).toHaveLength(0);
});

it("does not count a different meeting service as a confirmed Google Meet", async () => {
  remote.locations = [{ type: "integration", integration: "google-meet" }];
  await phone("reserve with Coach");
  const message = await phone("reserve option 1");
  expect(message).toContain("Google Meet");
  const confirm = message!.match(/^confirm reservation [a-f0-9]{6}$/m)![0];
  result.location = "https://meet.google.com.example.test/abc-defg-hij";
  expect(await phone(confirm)).toContain("can’t verify");
  expect(posts()).toHaveLength(1);
});

it("claims before submission and never retries after a lost response or replay", async () => {
  const confirm = await review();
  const ctx = inbound(confirm);
  let claimed = false;
  transport
    .mockResolvedValueOnce(success({ "2026-12-14": [start] }))
    .mockResolvedValueOnce(success([event]))
    .mockImplementationOnce(async () => {
      claimed = JSON.stringify(read()).includes('"claims":[{');
      throw Error("transport lost after submit");
    });
  const responses = await Promise.all([
    handle(confirm, ctx),
    handle(confirm, ctx),
  ]);
  expect(claimed).toBe(true);
  expect(responses.join(" ")).toContain("won’t retry");
  expect(responses.join(" ")).not.toContain("transport lost");
  await phone(confirm);
  const next = await phone("reserve with Coach");
  expect(next).not.toContain("reserve option 1");
  expect(posts()).toHaveLength(1);
});

it.each([
  { status: "pending" },
  { uid: "" },
  { price: 1 },
  { start: end },
  { paymentRequired: true },
  { end: start },
  { eventType: { id: 12, slug: "other" } },
  { hosts: [] },
  { attendees: [{ ...attendee, email: "other@example.test" }] },
  { location: "https://other.test" },
  { guests: ["extra@example.test"] },
])("never claims a mismatched receipt %j succeeded", async (change) => {
  const confirm = await review();
  Object.assign(result, change);
  const answer = await phone(confirm);
  expect(answer).toContain("can’t verify");
  expect(answer).not.toContain("example-ref");
  await phone(confirm);
  expect(posts()).toHaveLength(1);
});
