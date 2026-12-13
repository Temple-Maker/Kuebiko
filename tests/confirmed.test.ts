import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { config } from "../lib/config";
import { read, update } from "../lib/store";
import {
  confirmedSummary,
  handleConfirmedText,
  reservationSlot,
} from "../lib/personal/confirmed";
import { handleReservationText } from "../lib/personal/reservation";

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
const provider = {
  alias: "Test Coach",
  username: "example-coach",
  slug: "intro",
  eventTypeId: 45,
  attendeeName: "Test Person",
  attendeeEmail: "user@example.test",
  free: true,
};
const saved = {
  start: "2026-12-14T18:00:00Z",
  status: "accepted",
  uid: "private-reference",
  length: 30,
  price: 0,
};
const start = Date.parse(saved.start);
const transport = vi.fn<typeof fetch>();
function manual(raw: unknown = saved) {
  writeFileSync(
    join(config.dataDir, "cal-confirmation.json"),
    JSON.stringify(raw),
  );
}
beforeEach(() => {
  config.dataDir = mkdtempSync(join(tmpdir(), "test-confirmed-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T18:00:00Z"));
  vi.stubEnv("KUEBIKO_CAL_EVENT", JSON.stringify(provider));
  vi.stubEnv("CAL_API_KEY", undefined);
  vi.stubEnv("PHOTON_SENDER_ID", "line");
  vi.stubGlobal("fetch", transport);
});
afterEach(() => {
  rmSync(config.dataDir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  transport.mockReset();
});

it("answers saved meeting questions privately without a live status claim", () => {
  manual();
  const summary = confirmedSummary();
  expect(summary).toContain("Previously confirmed with Test Coach");
  expect(summary).toContain("Mon, Dec 14, 2026, 10:00 AM PST");
  expect(summary).toContain("Check Cal.com for changes or cancellations.");
  for (const privateText of [
    saved.uid,
    provider.attendeeName,
    provider.attendeeEmail,
    provider.username,
    saved.start,
  ])
    expect(summary).not.toContain(privateText);
  for (const text of [
    "My bookings",
    "Show me my bookings!",
    "list my Cal.com bookings",
    "When do I meet Test Coach?",
    "When am I meeting with Test Coach?",
    "what time is my meeting with test coach",
    "What time do I see Test Coach?",
    "When’s my next appointment with Test Coach?",
    "Am I booked with Test Coach?",
  ])
    expect(handleConfirmedText(text)).toBe(summary);
  expect(transport).not.toHaveBeenCalled();
});

it("leaves clinic, unrelated providers, approvals and changes for other handlers", () => {
  manual();
  for (const text of [
    "my appointments",
    "my appointments?",
    "when do I meet Bright Steps?",
    "when do I meet Test Coach tomorrow?",
    "cancel my bookings",
    "book with Test Coach",
    "move my meeting with Test Coach",
    "yes",
    "no",
    "help",
    "status",
  ])
    expect(handleConfirmedText(text)).toBeUndefined();
  vi.stubEnv("KUEBIKO_CAL_EVENT", undefined);
  expect(confirmedSummary()).toBeUndefined();
  expect(handleConfirmedText("my bookings")).toBeUndefined();
  expect(transport).not.toHaveBeenCalled();
});

it("includes only completed matching claims and deduplicates manual receipts", () => {
  manual();
  const next = Date.parse("2027-06-02T17:30:00Z");
  const claim = (at: number, event = 45) => ({
    start: at,
    uid: "private-claim",
    slot: reservationSlot(event, at),
    approval: "private-approval",
  });
  update((db) =>
    Object.assign(db, {
      calReservations: {
        claims: [
          claim(next),
          claim(start),
          claim(next + 60_000, 99),
          { ...claim(next + 120_000), uid: undefined },
          { ...claim(next + 180_000), start: undefined },
        ],
      },
    }),
  );
  const summary = confirmedSummary()!;
  expect(summary.match(/10:00 AM PST/g)).toHaveLength(1);
  expect(summary).toContain("Wed, Jun 2, 2027, 10:30 AM PDT");
  expect(summary).not.toMatch(/private|10:31|10:32|10:33/);
  expect(summary.indexOf("Dec 14")).toBeLessThan(summary.indexOf("Jun 2"));
  vi.setSystemTime(new Date("2027-01-01T12:00:00Z"));
  expect(confirmedSummary()).not.toContain("Dec 14");
  expect(transport).not.toHaveBeenCalled();
});

it("does not fabricate confirmations from missing or invalid files", () => {
  expect(confirmedSummary()).toBeUndefined();
  for (const change of [
    { status: "pending" },
    { uid: "" },
    { start: "invalid" },
    { price: 10 },
    { length: 60 },
  ]) {
    manual({ ...saved, ...change });
    expect(confirmedSummary()).toBeUndefined();
    expect(handleConfirmedText("my bookings")).toContain(
      "couldn’t find a saved confirmation",
    );
  }
  expect(transport).not.toHaveBeenCalled();
});

function setupBooking() {
  update((db) => {
    db.photonSpace = { personId: "human", spaceId: "space", senderId: "line" };
  });
  const owner = { id: 1, username: provider.username };
  const event = {
    id: provider.eventTypeId,
    slug: provider.slug,
    ownerId: owner.id,
    users: [owner],
    hidden: false,
    recurrence: null,
    bookingRequiresAuthentication: false,
    isInstantEvent: false,
    bookingUrl: "https://cal.com/example-coach/intro",
    lengthInMinutes: 30,
    locations: [{ type: "integration", integration: "google-meet" }],
    price: 0,
    currency: "usd",
    metadata: {},
    bookingFields: [],
  };
  transport.mockImplementation(async (input, init) => {
    const data =
      init?.method === "POST"
        ? {
            uid: "accepted-uid",
            status: "accepted",
            eventType: { id: provider.eventTypeId, slug: provider.slug },
            hosts: [owner],
            attendees: [
              {
                name: provider.attendeeName,
                email: provider.attendeeEmail,
                timeZone: "America/Los_Angeles",
              },
            ],
            start: saved.start,
            end: "2026-12-14T18:30:00Z",
            duration: 30,
            location: "https://meet.google.com/abc-defg-hij",
          }
        : new URL(String(input)).pathname === "/v2/slots"
          ? { "2026-12-14": [saved.start] }
          : [event];
    return Response.json({ status: "success", data });
  });
}
async function phone(text: string) {
  vi.setSystemTime(Date.now() + 1_000);
  const photonId = "in-" + read().messages.length;
  const sentAt = new Date().toISOString();
  update((db) =>
    db.messages.push({
      id: photonId,
      direction: "in",
      channel: "photon",
      photonOrigin: {
        personId: "human",
        spaceId: "space",
        senderId: "line",
        projectId: "project",
        sentAt,
      },
      text,
      at: sentAt,
    }),
  );
  const response = await handleReservationText(text, {
    by: "photon",
    sentAt,
    photonId,
  });
  if (response)
    update((db) =>
      db.messages.push({
        id: "out-" + photonId,
        direction: "out",
        channel: "photon",
        text: response,
        at: sentAt,
        replyTo: photonId,
        providerId: "provider-" + photonId,
        mocked: false,
      }),
    );
  return response;
}
async function preview() {
  expect(await phone("reserve with Test Coach")).toContain(
    "Which time works for you?",
  );
  expect(await phone("1")).toContain("Should I book this time");
  return "yes";
}
it("blocks an identical prior booking at offer time and again before submission", async () => {
  setupBooking();
  const approve = await preview();
  manual();
  expect(await phone(approve)).not.toContain("confirmed your booking");
  expect(await phone("reserve with Test Coach")).not.toContain(
    "Which time works for you?",
  );
  expect(transport.mock.calls.every(([, init]) => init?.method === "GET")).toBe(
    true,
  );
});
it("fails closed when the private receipt becomes unreadable", async () => {
  setupBooking();
  const approve = await preview();
  writeFileSync(join(config.dataDir, "cal-confirmation.json"), "{");
  await phone(approve);
  expect(transport.mock.calls.every(([, init]) => init?.method === "GET")).toBe(
    true,
  );
});
it("can answer follow-up questions after a matching accepted booking", async () => {
  setupBooking();
  expect(await phone(await preview())).toContain("confirmed your booking");
  const count = transport.mock.calls.length;
  const answer = handleConfirmedText("When do I meet Test Coach?");
  expect(answer).toContain("10:00 AM PST");
  expect(answer).not.toMatch(/accepted-uid|Test Person|user@|example-coach/);
  expect(transport).toHaveBeenCalledTimes(count);
});
