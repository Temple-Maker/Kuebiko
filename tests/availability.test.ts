import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mismatchedSlot } from "../lib/autonomy/recovery";
import { handleAvailabilityText as reply } from "../lib/personal/availability";
import type { Message } from "../lib/store";

const messages: Message[] = [];
const phone = { senderId: "line", personId: "owner", spaceId: "direct" };
vi.mock("../lib/store", () => ({
  read: () => ({ messages, photonSpace: phone }),
}));
vi.mock("../lib/config", () => ({
  config: {
    photon: {
      mock: false,
      apiKey: "fixture",
      webhookSecret: "fixture",
      projectId: "project",
      spaceId: "direct",
    },
  },
}));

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
  vi.stubEnv("KUEBIKO_CAL_EVENT", undefined);
  vi.stubEnv("PHOTON_SENDER_ID", phone.senderId);
  messages.length = 0;
  vi.stubGlobal("fetch", lookup);
});

const event = {
  alias: "Coach",
  username: "example-coach",
  slug: "intro-30",
  eventTypeId: 12,
  attendeeName: "Test Person",
  attendeeEmail: "person@example.test",
  free: true,
};

it.each([
  "Book with Coach tomorrow at 10 am",
  "book with COACH, today at 3:15 PM Pacific time.",
  "Book with Coach on Monday, Dec 14, 2026 at 10am",
  "Book with Coach at 10:30 a.m. on Monday",
  "Book with Coach on 2026-12-14 at 16:30",
  "Book with Coach for next Tuesday at 1 pm, please",
])(
  "passes the configured timed request to the planner without a lookup for %s",
  async (text) => {
    vi.stubEnv("KUEBIKO_CAL_EVENT", JSON.stringify(event));
    vi.stubEnv("KUEBIKO_SCHEDULES", undefined);
    expect(await reply(text)).toBeUndefined();
    expect(lookup).not.toHaveBeenCalled();
  },
);

it("keeps exact alias lookups while allowing explicit dates for a multiword alias", async () => {
  vi.stubEnv(
    "KUEBIKO_CAL_EVENT",
    JSON.stringify({ ...event, alias: "Life Coach" }),
  );
  expect(await reply("Book with LIFE  coach Dec 14 at 10 AM")).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  lookup.mockResolvedValueOnce(Response.json({ status: "success", data: {} }));
  expect(await reply("Book with Life Coach")).toContain(link);
  expect(lookup).toHaveBeenCalledOnce();
  expect(lookup.mock.calls[0][1]?.method).toBe("GET");
});

it("does not route unrelated names, extra instructions or unconfigured events as booking requests", async () => {
  vi.stubEnv("KUEBIKO_CAL_EVENT", JSON.stringify(event));
  for (const text of [
    "Book with Coaches tomorrow at 10 am",
    "Book with Coach Smith tomorrow at 10 am",
    "Book with Tutor tomorrow at 10 am",
    "Book with Coach tomorrow at 10 am and send an email",
    "Book with Coach tomorrow at 10 am https://other.test/",
    "Check availability for Coach tomorrow at 10 am",
  ])
    expect(await reply(text)).toContain("booking link");
  for (const value of [
    undefined,
    "{",
    JSON.stringify({ ...event, free: false }),
  ]) {
    vi.stubEnv("KUEBIKO_CAL_EVENT", value);
    expect(await reply("Book with Coach tomorrow at 10 am")).toContain(
      "booking link",
    );
  }
  expect(lookup).not.toHaveBeenCalled();
});
afterEach(() => {
  lookup.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

it("lists only public aliases and asks a natural question without making a request", async () => {
  const list = await reply("Appointment providers?");
  expect(list).toBe(
    "Appointment providers\nLife Coach\nTutor\nWhose openings should I check?",
  );
  expect(await reply("book with")).toBe(list);
  expect(lookup).not.toHaveBeenCalled();
});

it("offers only actual choices or asks one question for the missing link", async () => {
  for (const input of [
    "Who can I book with?",
    "Which providers can you check?",
    "Could you check appointment availability, please?",
    "Whose calendars can you check?",
  ]) {
    expect(await reply(input)).toBe(
      "I can check openings with Life Coach or Tutor. Who would you like to see?",
    );
  }
  vi.stubEnv("KUEBIKO_SCHEDULES", undefined);
  for (const input of [
    "Who can I book with?",
    "check availability for Someone Private",
    "Book with Tutor",
  ]) {
    const result = await reply(input);
    expect(result).toMatch(/Can you share the provider’s booking link\?$/);
    expect(result?.match(/\?/g)).toHaveLength(1);
    expect(result).not.toMatch(/Someone Private|KUEBIKO|config|\.env|https:/i);
  }
  expect(lookup).not.toHaveBeenCalled();
});

it.each([
  "When is Life Coach free?",
  "When’s Life Coach available, please?",
  "When can I see Life Coach?",
  "Does Life Coach have any openings?",
  "Could you please check LIFE coach’s calendar?",
  "Can you check availability for Life Coach?",
  "What’s Life Coach's next opening?",
  "Show me Life Coach’s openings",
  "Any openings with Life Coach?",
  "What's the next available appointment with Life Coach?",
  "Check availability for Life Coach, please.",
])("uses the same calendar evidence for %s", async (text) => {
  lookup.mockResolvedValueOnce(
    Response.json({
      status: "success",
      data: {
        "2026-12-14": ["2026-12-14T17:00:00Z"],
      },
    }),
  );
  const response = await reply(text);
  expect(response).toBe(
    [
      "Next openings for Life Coach (America/Los_Angeles)",
      "Mon, Dec 14, 9:00 AM PST",
      "Nothing has been booked. See the full calendar and book on Cal.com.",
      link,
    ].join("\n"),
  );
  expect(mismatchedSlot("Life Coach has Monday at 9:00 AM.", [response!])).toBe(
    false,
  );
  expect(
    mismatchedSlot("Life Coach has Monday at 10:00 AM.", [response!]),
  ).toBe(true);
  expect(lookup).toHaveBeenCalledOnce();
  expect(lookup.mock.calls[0][1]?.method).toBe("GET");
});

it("leaves alternatives and compound instructions to the planner without dropping constraints", async () => {
  vi.stubEnv(
    "KUEBIKO_SCHEDULES",
    JSON.stringify({
      Cedar: "short/visit",
      "Cedar Studio": "cedar/visit",
      "Juniper Studio": "juniper/visit",
      "Dr. O’Neill": "doctor/visit",
    }),
  );
  for (const text of [
    "Check availability for Cedar Studio. If it’s full, try Juniper Studio.",
    "Check availability for Cedar Studio and Juniper Studio.",
    "Check availability for Dr. O’Neill or Cedar Studio",
    "When is Cedar Studio free tomorrow?",
    "Any openings with Cedar Studio after 3pm?",
    "Does Cedar Studio have openings? Book the first one.",
    "My note says when is Cedar free?",
  ])
    expect(await reply(text)).toBeUndefined();
  expect(lookup).not.toHaveBeenCalled();
  lookup.mockResolvedValueOnce(Response.json({ status: "success", data: {} }));
  expect(await reply("Check availability for Cedar Studio")).toContain(
    "https://cal.com/cedar/visit",
  );
  expect(lookup).toHaveBeenCalledOnce();
});

it("passes dates after a complete saved name to the planner without guessing an alias", async () => {
  vi.stubEnv(
    "KUEBIKO_SCHEDULES",
    JSON.stringify({
      Maple: "maple/other",
      "Maple Studio": "maple/visit",
      "Maple Studio Friday": "maple/fridays",
    }),
  );
  for (const text of [
    "Check availability for Maple Studio on Thursday.",
    "Check availability for Maple Studio Thursday after 3 PM",
    "Check availability for Maple Studio on Thurs. after 3p.m.",
    "Check availability for Maple Studio before noon",
    "Check availability for Maple Studio on Thursday or Friday",
  ])
    expect(await reply(text)).toBeUndefined();
  expect(
    await reply("Check availability for Maple Studio East on Thursday"),
  ).toContain("booking link");
  expect(lookup).not.toHaveBeenCalled();
  lookup.mockResolvedValueOnce(Response.json({ status: "success", data: {} }));
  expect(await reply("Check availability for Maple Studio Friday")).toContain(
    "https://cal.com/maple/fridays",
  );
  expect(lookup).toHaveBeenCalledOnce();
});

const windowSlots = [
  "2026-12-14T17:00:00Z",
  "2026-12-15T17:00:00Z",
  "2026-12-17T01:00:00Z", // Wednesday afternoon in Pacific time.
  "2026-12-17T17:30:00Z",
  "2026-12-17T20:00:00Z",
  "2026-12-17T23:00:00Z",
  "2026-12-18T00:30:00Z", // Thursday afternoon in Pacific time.
  "2026-12-18T02:00:00Z",
  "2026-12-18T07:00:00Z",
  "2026-12-18T08:00:00Z",
  "2026-12-25T01:00:00Z",
];

async function calendarRead(windowText?: string, slots = windowSlots) {
  lookup.mockResolvedValueOnce(
    Response.json({
      status: "success",
      data: slots.length ? { "2026-12-17": slots } : {},
    }),
  );
  return (await reply(
    "Check availability for Life Coach",
    undefined,
    windowText,
  ))!;
}

it("filters the full set by Pacific weekday and clock before taking three, entirely locally", async () => {
  const result = await calendarRead(
    "Actually, I’m only free Thursday after 3 PM. Any openings then?",
  );
  expect(result.split("\n")).toEqual([
    "Next openings for Life Coach (America/Los_Angeles)",
    "Thu, Dec 17, 4:30 PM PST",
    "Thu, Dec 17, 6:00 PM PST",
    "Thu, Dec 17, 11:00 PM PST",
    "Nothing has been booked. See the full calendar and book on Cal.com.",
    link,
  ]);
  expect(mismatchedSlot("Life Coach Thursday at 4:30 PM", [result])).toBe(
    false,
  );
  expect(mismatchedSlot("Life Coach Thursday at 3 PM", [result])).toBe(true);
  expect(lookup).toHaveBeenCalledOnce();
  const [url, options] = lookup.mock.calls[0];
  expect(options?.method).toBe("GET");
  expect(Object.fromEntries(new URL(String(url)).searchParams)).toEqual({
    username: "example-coach",
    eventTypeSlug: "intro-30",
    start: "2026-12-13T18:00:00.000Z",
    end: "2026-12-27T18:00:00.000Z",
    timeZone: "America/Los_Angeles",
  });
});

it.each([
  [
    "Check availability for Life Coach on Thursday.",
    ["Thu, Dec 17, 9:30 AM", "Thu, Dec 17, 12:00 PM", "Thu, Dec 17, 3:00 PM"],
  ],
  [
    "Check availability for Life Coach Thursday after 4:30 p.m.",
    ["Thu, Dec 17, 6:00 PM", "Thu, Dec 17, 11:00 PM", "Thu, Dec 24, 5:00 PM"],
  ],
  ["Any openings before noon on Thursday?", ["Thu, Dec 17, 9:30 AM"]],
  ["Thursday at 12 PM", ["Thu, Dec 17, 12:00 PM"]],
  [
    "Before 9:30 AM Pacific",
    ["Mon, Dec 14, 9:00 AM", "Tue, Dec 15, 9:00 AM", "Fri, Dec 18, 12:00 AM"],
  ],
  ["Friday at midnight", ["Fri, Dec 18, 12:00 AM"]],
  ["Thu at 16:30", ["Thu, Dec 17, 4:30 PM"]],
] as const)(
  "applies the requested window for %s",
  async (request, expected) => {
    const result = await calendarRead(request);
    expect(result.split("\n").slice(1, -2)).toEqual(
      expected.map((row) => row + " PST"),
    );
  },
);

it("distinguishes no matching slots from a completely empty calendar and preserves provider grounding", async () => {
  const noMatch = await calendarRead("Thursday after 11 PM");
  expect(noMatch).toMatch(
    /^Cal\.com shows no openings for Life Coach in the next 14 days that match/,
  );
  expect(noMatch).toContain("Other times are available.");
  expect(noMatch.split("\n").at(-1)).toBe(link);
  const other =
    "Next openings for Life (America/Los_Angeles)\nThu, Dec 17, 9:00 AM PST";
  expect(
    mismatchedSlot("Life Coach has Thursday at 9 AM", [other, noMatch]),
  ).toBe(true);
  const empty = await calendarRead("Thursday after 11 PM", []);
  expect(empty.split("\n")[0]).toBe(
    "Cal.com shows no openings for Life Coach in the next 14 days (America/Los_Angeles).",
  );
  expect(empty).not.toContain("Other times");
  lookup.mockRejectedValueOnce(new Error("offline"));
  const failed = await reply(
    "Check availability for Life Coach",
    undefined,
    "Thursday",
  );
  expect(failed).toContain("I couldn’t check availability");
  expect(failed).not.toContain("no openings");
});

it("keeps the unfiltered evidence when the current turn does not specify a single clear window", async () => {
  const original = await calendarRead();
  for (const text of [
    "Thursday or Friday after 3 PM",
    "I'm not free on Thursday.",
    "Don't book Thursday at 3 PM. Check openings.",
    "I prefer Thursday if possible.",
    "Only Thursday after 3",
    "Thursday before 3 PM Eastern",
    "Thursday after 3 PM and before 5 PM",
    "Thursday between 3 PM and 5 PM",
    "Thursday, Dec 24",
    "Thursday at 13:75 PM",
    "Is parking free on Thursday after 3 PM? Any openings?",
    "Check Life Coach. My notes say ‘Thursday’.",
  ])
    expect(await calendarRead(text), text).toBe(original);
});

it("separates scheduling words from provider names in the original request", async () => {
  vi.stubEnv(
    "KUEBIKO_SCHEDULES",
    JSON.stringify({
      ...schedules,
      "Thursday Studio": "other/calendar",
      Friday: "other/friday",
    }),
  );
  lookup.mockResolvedValueOnce(
    Response.json({
      status: "success",
      data: { "2026-12-17": windowSlots },
    }),
  );
  const result = await reply(
    "Check availability for Thursday Studio",
    undefined,
    "Check availability for Thursday Studio on Friday.",
  );
  expect(result?.split("\n").slice(1, -2)).toEqual([
    "Fri, Dec 18, 12:00 AM PST",
  ]);
  expect(result).toContain("https://cal.com/other/calendar");
  const compound = await calendarRead(
    "Check availability for Life Coach on Thurs. after 3p.m. If it's full, try Thursday Studio instead. Don't book.",
  );
  expect(compound.split("\n")[1]).toBe("Thu, Dec 17, 4:30 PM PST");
});

it("uses Pacific clock time during daylight saving and preserves repeated hours", async () => {
  vi.setSystemTime(new Date("2026-10-31T12:00:00Z"));
  const slots = [
    "2026-11-01T07:30:00Z",
    "2026-11-01T08:30:00Z",
    "2026-11-01T09:30:00Z",
  ];
  const result = await calendarRead("Sunday at 1:30 AM", slots);
  expect(result.split("\n").slice(1, -2)).toEqual([
    "Sun, Nov 1, 1:30 AM PDT",
    "Sun, Nov 1, 1:30 AM PST",
  ]);
  expect(
    (await calendarRead("Sunday at 1:30 AM PST", slots))
      .split("\n")
      .slice(1, -2),
  ).toEqual(["Sun, Nov 1, 1:30 AM PST"]);
});

async function exchange(channel: "photon" | "console", choice = "Tutor") {
  const at = (ms: number) => new Date(Date.now() - ms).toISOString();
  const user = (id: string, text: string, ms: number): Message => ({
    id,
    text,
    channel,
    direction: "in",
    at: at(ms),
    ...(channel === "photon" && {
      photonOrigin: { ...phone, projectId: "project", sentAt: at(ms) },
    }),
  });
  const source = user("question", "Who can I book with?", 2000);
  const prompt: Message = {
    id: "prompt",
    channel,
    direction: "out",
    text: (await reply(source.text))!,
    at: at(1000),
    ...(channel === "photon" && {
      providerId: "delivered",
      replyTo: source.id,
      mocked: false,
    }),
  };
  const answer = user("choice", choice, 0);
  messages.splice(0, messages.length, source, prompt, answer);
  return {
    by: "photon",
    photonId: answer.id,
    sentAt: answer.at,
    parentMessageId: prompt.providerId,
  };
}

it("accepts the exact provider as a short answer on the current web or signed phone turn", async () => {
  const linked = await exchange("photon");
  for (const ctx of [
    linked,
    { ...linked, parentMessageId: undefined },
    { by: "web" },
  ]) {
    if (ctx.by === "web") await exchange("console");
    lookup.mockResolvedValueOnce(
      Response.json({ status: "success", data: {} }),
    );
    expect(await reply("Tutor", ctx)).toContain(
      "https://cal.com/example-tutor/quick-chat",
    );
  }
  expect(lookup).toHaveBeenCalledTimes(3);
});

it("uses the complete alias before interpreting a polite ending or a shorter name", async () => {
  vi.stubEnv(
    "KUEBIKO_SCHEDULES",
    JSON.stringify({
      Tutor: schedules.Tutor,
      "Tutor Please": "other/lesson",
      Yes: "other/yes",
    }),
  );
  for (const text of ["Tutor Please", "Tutor, please."]) {
    const ctx = await exchange("photon", text);
    lookup.mockResolvedValueOnce(
      Response.json({ status: "success", data: {} }),
    );
    expect(await reply(text, ctx)).toContain(
      text === "Tutor Please"
        ? "https://cal.com/other/lesson"
        : "https://cal.com/example-tutor/quick-chat",
    );
  }
  for (const text of [
    "Can you tutor?",
    "Yes",
    "Tutor or Tutor Please",
    "Tutor tomorrow",
  ]) {
    expect(await reply(text, await exchange("photon", text))).toBeUndefined();
  }
  expect(lookup).toHaveBeenCalledTimes(2);
});

it("requires the fresh question, same owner and thread, and the exact current choice", async () => {
  const ctx = await exchange("photon");
  expect(await reply("Tutor")).toBeUndefined();
  expect(await reply("Life Coach", ctx)).toBeUndefined();
  expect(await reply("Tutor", { by: "web" })).toBeUndefined();
  expect(
    await reply("Tutor", { ...ctx, parentMessageId: "old" }),
  ).toBeUndefined();
  expect(await reply("Tutor", { ...ctx, sentAt: undefined })).toBeUndefined();
  for (const change of [
    () => (messages[0].photonOrigin!.personId = "other"),
    () => (messages[2].photonOrigin!.senderId = "other"),
    () => (messages[1].replyTo = "unrelated"),
    () => (messages[1].text = "Should I send this?"),
    () => (messages[1].failed = true),
    () => (messages[1].mocked = true),
    () => messages.unshift({ ...messages[1], id: "ambiguous" }),
    () => messages.push({ ...messages[2], id: "newer" }),
    () => vi.advanceTimersByTime(5 * 60_000),
  ]) {
    const context = await exchange("photon");
    change();
    expect(await reply("Tutor", context)).toBeUndefined();
  }
  await exchange("console", "Tut");
  expect(await reply("Tut", { by: "web" })).toBeUndefined();
  await exchange("console");
  vi.stubEnv("KUEBIKO_SCHEDULES", JSON.stringify({ Tutor: schedules.Tutor }));
  expect(await reply("Tutor", { by: "web" })).toBeUndefined();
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
    "Does Bright Steps have any openings?",
    "When is shipping free?",
    "check my calendar",
    "Tutor",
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
      expect(await reply(text)).toContain("booking link");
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
    expect(await reply("book with Bad")).toContain("booking link");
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
    expect(message).toContain("booking link");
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
