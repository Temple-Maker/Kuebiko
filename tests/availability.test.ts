import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleAvailabilityText as reply } from "../lib/personal/availability";

const lookup = vi.fn<typeof fetch>();
const link = "https://cal.com/example-coach/intro-30";
const schedules = {
  "Life Coach": "example-coach/intro-30",
  Tutor: "example-tutor/quick-chat",
};

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T18:00:00Z"));
  vi.stubEnv("KUEBIKO_SCHEDULES", JSON.stringify(schedules));
  vi.stubGlobal("fetch", lookup);
});
afterEach(() => {
  lookup.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("lists only public aliases and gives an example without making a request", async () => {
  const list = await reply("Appointment providers?");
  expect(list).toContain("Life Coach");
  expect(list).toContain("Tutor");
  expect(list).toContain("check availability for Life Coach");
  expect(list).not.toContain("example-coach");
  expect(await reply("book with")).toBe(list);
  expect(lookup).not.toHaveBeenCalled();
});

it("passes unrelated messages, decisions and Bright Steps requests through", async () => {
  for (const text of [
    "yes",
    "no",
    "yes abc123",
    "help",
    "cancel",
    "status",
    "1",
    "more",
    "my appointments",
    "what’s in my inbox?",
    "book an appointment",
    "check availability for Bright Steps",
    "Book with Maya at Bright Steps",
    "check availability for Monday morning",
    "check availability for tomorrow",
    "check availability for speech therapy",
    "fill out a form",
    "pay my bill",
    "do not book with Tutor",
    "my note says book with Tutor",
  ])
    expect(await reply(text)).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
});

it("gives setup guidance when no usable schedule is configured", async () => {
  for (const value of [
    undefined,
    "{",
    "null",
    "[]",
    "{}",
    '{"Tutor":null}',
    '{"Bright Steps":"example/visit"}',
    '{"Coach":"one/visit","coach":"two/visit"}',
  ]) {
    vi.stubEnv("KUEBIKO_SCHEDULES", value);
    for (const text of ["appointment providers", "book with Tutor"]) {
      expect(await reply(text)).toContain("KUEBIKO_SCHEDULES");
    }
  }
  expect(lookup).not.toHaveBeenCalled();
});

it("never follows chat URLs or invalid configuration and never echoes raw input", async () => {
  for (const path of [
    "https://other.test/a",
    "//other.test/a",
    "other.test/a",
    "a/b/c",
    "a/..",
    "../b",
    "a/%2f",
    "a/b#here",
    "a/b?data=detail",
    "a\\b/c",
  ]) {
    vi.stubEnv(
      "KUEBIKO_SCHEDULES",
      JSON.stringify({ ...schedules, Bad: path }),
    );
    expect(await reply("book with Bad")).toContain("appointment providers");
    expect(await reply("appointment providers")).not.toContain("Bad");
  }
  for (const raw of [
    "https://other.test/request",
    "someone/event",
    "__proto__",
    "constructor",
    "Tutor and send my private note",
    "Tutor?override",
  ]) {
    const message = await reply("check availability for " + raw);
    expect(message).toContain("appointment providers");
    expect(message).not.toContain(raw);
  }
  expect(lookup).not.toHaveBeenCalled();
});

it("fetches only public slots and displays three sorted, distinct future times in Pacific time", async () => {
  lookup.mockResolvedValueOnce(
    Response.json({
      status: "success",
      data: {
        "2026-12-15": [{ start: "2026-12-15T11:00:00-08:00" }],
        "2026-12-14": [
          "2026-12-14T22:00:00Z",
          { start: "2026-12-14T09:00:00.000-08:00", bookingUid: "hidden" },
          "2026-12-14T17:00:00Z",
        ],
        "2026-12-13": [
          "2026-12-13T18:00:00Z",
          "2026-12-13T17:00:00Z",
          "2026-12-14T00:15:00Z",
        ],
      },
    }),
  );
  const message = await reply("  Check availability for LIFE   coach? ");
  expect(lookup).toHaveBeenCalledOnce();
  const [input, options] = lookup.mock.calls[0];
  const url = new URL(String(input));
  expect(url.origin + url.pathname).toBe("https://api.cal.com/v2/slots");
  expect(Object.fromEntries(url.searchParams)).toEqual({
    username: "example-coach",
    eventTypeSlug: "intro-30",
    start: "2026-12-13T18:00:00.000Z",
    end: "2026-12-27T18:00:00.000Z",
    timeZone: "America/Los_Angeles",
  });
  expect(options).toMatchObject({
    method: "GET",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    signal: expect.any(AbortSignal),
  });
  expect(options?.body).toBeUndefined();
  expect(Object.fromEntries(new Headers(options?.headers))).toEqual({
    accept: "application/json",
    "cal-api-version": "2024-09-04",
  });
  expect(message?.split("\n")).toEqual([
    "Next openings for Life Coach (America/Los_Angeles)",
    "Sun, Dec 13, 4:15 PM PST",
    "Mon, Dec 14, 9:00 AM PST",
    "Mon, Dec 14, 2:00 PM PST",
    expect.stringContaining("Nothing has been booked"),
    link,
  ]);
});

it("does not reserve a slot and distinguishes the two fall-back hours", async () => {
  vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
  lookup.mockResolvedValueOnce(
    Response.json({
      status: "success",
      data: { "2026-11-01": ["2026-11-01T08:30:00Z", "2026-11-01T09:30:00Z"] },
    }),
  );
  const message = await reply("book with tutor");
  expect(message).toContain("1:30 AM PDT");
  expect(message).toContain("1:30 AM PST");
  expect(message).toContain("Nothing has been booked");
  expect(message).toContain("https://cal.com/example-tutor/quick-chat");
  expect(lookup).toHaveBeenCalledOnce();
  expect(lookup.mock.calls[0][1]?.method).toBe("GET");
  expect(await reply("yes")).toBeUndefined();
  expect(lookup).toHaveBeenCalledOnce();
});

it("limits an empty result to the checked window and still offers the official link", async () => {
  for (const data of [{}, { "2027-01-01": ["2027-01-01T12:00:00Z"] }]) {
    lookup.mockResolvedValueOnce(Response.json({ status: "success", data }));
    const message = await reply("book with Life Coach");
    expect(message).toContain("no openings for Life Coach in the next 14 days");
    expect(message).toContain("Nothing has been booked");
    expect(message).toContain(link);
  }
});

it("distinguishes failed checks from empty calendars and keeps raw errors private", async () => {
  for (const response of [
    new Response("hidden", { status: 401 }),
    new Response("hidden", { status: 429 }),
    Response.redirect("https://other.test/hidden"),
    new Response("hidden"),
    Response.json({ status: "error", data: {} }),
    Response.json({ status: "success", data: [] }),
    Response.json({ status: "success", data: { error: [] } }),
    Response.json({
      status: "success",
      data: { "2026-12-13": [{ start: "hidden" }] },
    }),
    Response.json({
      status: "success",
      data: { "2026-12-13": ["2026-12-13T21:00:00"] },
    }),
    Response.json({
      status: "success",
      data: {},
      extra: "x".repeat(520_000 + 5000),
    }),
  ]) {
    lookup.mockResolvedValueOnce(response);
    const message = await reply("book with Life Coach");
    expect(message).toContain("couldn’t check availability");
    expect(message).not.toMatch(/no openings|hidden|other\.test/);
    expect(message).toContain("Nothing has been booked");
    expect(message).toContain(link);
  }
});

it("times out and hands off without retrying", async () => {
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(AbortSignal.abort());
  lookup.mockImplementationOnce(async (_, init) => {
    init?.signal?.throwIfAborted();
    return Response.json({ status: "success", data: {} });
  });
  const message = await reply("book with Life Coach");
  expect(timeout).toHaveBeenCalledWith(5_000);
  expect(lookup).toHaveBeenCalledOnce();
  expect(message).toContain("couldn’t check availability");
  expect(message).toContain(link);
});
