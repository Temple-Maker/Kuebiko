import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { converse } from "@/lib/autonomy/assistant";
import { think, metric } from "@/lib/autonomy/model";
import {
  askCity,
  askDay,
  noForecast,
  unsolicitedForecast,
  weatherClaim,
  weatherRequest,
} from "@/lib/autonomy/weather";
import { config } from "@/lib/config";
import { researchForAgent } from "@/lib/personal/research";
import { update } from "@/lib/store";

vi.mock(import("@/lib/autonomy/model"), async (original) => ({
  ...(await original()),
  think: vi.fn(),
  metric: vi.fn(),
}));
vi.mock("@/lib/personal/research", () => ({ researchForAgent: vi.fn() }));

const ctx = { by: "web" };
const usage = { input_tokens: 10, output_tokens: 5 };
const note = "I have to bring the umbrella.";
const question = "Do I need to bring an umbrella in Seattle tomorrow?";
const rainPlan =
  "Actually, it’s supposed to rain and I only have $40 total for both of us. What would you recommend?";
const cite = "https://forecast.weather.gov/Seattle";
const report = (fact: string, url = cite) => ({
  status: "verified" as const,
  text: "Web research · " + fact + "\n" + url,
});
const forecast = report("Seattle has a 30% chance of rain tomorrow.");
const plan = vi.mocked(think);
const lookup = vi.mocked(researchForAgent);
function say(text: string) {
  plan.mockResolvedValueOnce({ text, usage, call: undefined, args: {} });
}
function use(place: string, name = "weather") {
  const args: Record<string, string> =
    name === "weather" ? { place } : { query: place, mode: "verify" };
  plan.mockResolvedValueOnce({
    text: "",
    usage,
    args,
    call: {
      type: "function_call",
      name,
      call_id: "lookup",
      arguments: JSON.stringify(args),
    },
  });
}
function exchange(user: string, reply: string) {
  update((db) => {
    for (const [direction, text] of [
      ["in", user],
      ["out", reply],
    ] as const)
      db.messages.push({
        direction,
        text,
        channel: "console",
        id: String(db.messages.length),
        at: new Date().toISOString(),
      });
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  const original = config.dataDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "florence-weather-"));
  config.dataDir = dir;
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  return () => {
    vi.unstubAllGlobals();
    config.dataDir = original;
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

it("corrects the live umbrella guess without searching or turning a statement into an action", async () => {
  say("Good call — it looks like rain’s possible.");
  say("Keeping it next to your keys might help.");
  expect(await converse(note, ctx)).toContain("keys");
  expect(plan.mock.calls[1][2]).toEqual([]);
  expect(JSON.stringify(plan.mock.calls[1][1])).not.toContain("rain");
  expect(lookup).not.toHaveBeenCalled();
});
it("stops after a second unverified forecast", async () => {
  say("Rain looks likely this afternoon.");
  say("It’ll stay dry today.");
  expect(await converse(note, ctx)).toMatch(/haven’t verified/);
  expect(plan).toHaveBeenCalledTimes(2);
  expect(lookup).not.toHaveBeenCalled();
});
it.each([
  note,
  "Don't look up the weather. Is it raining in Seattle?",
  "Without looking it up, will it rain?",
])("declines unsolicited or excluded lookups for %s", async (text) => {
  use("Seattle weather today", "research");
  await converse(text, ctx);
  expect(lookup).not.toHaveBeenCalled();
});
it.each([
  ["If it rains, bring an umbrella.", note],
  ["Want me to check the forecast?", note],
  ["Put it next to your keys.", note],
  ["Leave your umbrella by the door.", note],
  ["You said it was raining.", "It was raining."],
  ["Try a museum for a rainy day.", "Rainy-day date ideas?"],
  ["It’s clear you need more time.", "Can you help me plan?"],
  ["Cloudy with a chance of pancakes.", "Write a weather joke."],
  ["72°F is about 22°C.", "Convert 72°F to Celsius."],
])("keeps a safe statement — %s", (reply, request) => {
  expect(weatherRequest(request, [])).toBeUndefined();
  expect(weatherClaim(reply, request)).toBe(false);
});
it.each([
  "I have to bring the umbrella.",
  "I love this weather.",
  "Remind me to take the umbrella.",
  "Find us a rainy-day date in Seattle.",
  "Why does it rain?",
  "What is an umbrella?",
  "Where can I buy an umbrella in Seattle?",
  "How can I repair my umbrella?",
  "What's the sales forecast?",
  rainPlan,
  "There is rain in the forecast. What should we do?",
  "Rain is expected tomorrow. Any indoor ideas under $35?",
  "It's going to snow. Where should we go?",
])("does not make a forecast request from %s", (text) => {
  expect(weatherRequest(text, [])).toBeUndefined();
});

it.each([
  "Before you recommend an outing, will it rain in Seattle tomorrow?",
  "Can you check the forecast for our outing?",
  "Can you check whether it is supposed to rain before recommending indoor activities?",
  "Will it rain tomorrow, or do we need rainy-day activities?",
  "Should I bring an umbrella to our outing?",
])("preserves an explicit forecast request — %s", (text) => {
  expect(weatherRequest(text, [])).toBe(text);
});

it("keeps planning research available when rain is a supplied constraint", async () => {
  use("Seattle indoor activities Saturday", "research");
  lookup.mockResolvedValueOnce(report("The gallery is open Saturday.", "https://gallery.example.org"));
  say("Try the indoor gallery.");
  expect(await converse(rainPlan, ctx)).toContain("gallery");
  expect(lookup).toHaveBeenCalledExactlyOnceWith("Seattle indoor activities Saturday", "verify");
  expect(unsolicitedForecast("Seattle weather tomorrow", rainPlan)).toBe(true);
  expect(unsolicitedForecast("Seattle rainy-day activities tomorrow", rainPlan)).toBe(false);
  expect(unsolicitedForecast("Seattle rainy-day activities forecast tomorrow", rainPlan)).toBe(true);
  expect(weatherClaim("My rainy-day pick is the gallery.", rainPlan)).toBe(false);
  expect(weatherClaim("It'll be a rainy day tomorrow.", rainPlan)).toBe(true);
});

it("uses the cited forecast itself without rewriting its probability", async () => {
  use("Seattle");
  lookup.mockResolvedValueOnce(forecast);
  expect(await converse(question, ctx)).toBe(forecast.text);
  expect(plan.mock.calls[0][2].map((t) => t.name)).toEqual(["weather"]);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/Seattle tomorrow .*rain chance/),
    "verify",
  );
  expect(plan).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(vi.mocked(metric).mock.calls)).not.toMatch(
    /Seattle|umbrella|weather\.gov/,
  );
});
it("asks for only the missing city and retains tomorrow on a short reply", async () => {
  const user = "Will it rain tomorrow?";
  use("");
  const ask = await converse(user, ctx);
  expect(ask).toBe(askCity);
  expect(lookup).not.toHaveBeenCalled();
  exchange(user, ask);
  use("Seattle");
  lookup.mockResolvedValueOnce(forecast);
  expect(await converse("Seattle.", ctx)).toBe(forecast.text);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining("Seattle tomorrow"),
    "verify",
  );
});
it("does not use a city from history or a previous forecast as evidence", async () => {
  exchange(question, forecast.text);
  use("Seattle");
  expect(await converse("Will it rain tomorrow?", ctx)).toBe(askCity);
  expect(lookup).not.toHaveBeenCalled();
});

it("keeps a forecast and one-read limit through city and day clarification", async () => {
  const request = "Will it rain on Friday or Saturday? Only one search.";
  use("");
  expect(await converse(request, ctx)).toBe(askCity);
  exchange(request, askCity);
  use("Seattle");
  expect(await converse("Seattle.", ctx)).toBe(askDay);
  exchange("Seattle.", askDay);
  expect(lookup).not.toHaveBeenCalled();
  use("");
  lookup.mockResolvedValueOnce({ status: "unverified", text: "No citation." });
  expect(await converse("Tomorrow.", ctx)).toBe(noForecast);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(
    "Seattle Tomorrow local weather rain chance include city and day",
    "verify",
  );
});

it("uses the clarified day instead of the ambiguous original dates", async () => {
  exchange("Will it rain in Seattle on Friday or Saturday?", askDay);
  use("Seattle");
  lookup.mockResolvedValueOnce(forecast);
  expect(await converse("Tomorrow.", ctx)).toBe(forecast.text);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/^Seattle Tomorrow local weather/),
    "verify",
  );
});

it("limits day follow-ups to a pending forecast with a safe city", () => {
  const chain = (request: string, city: string) => [
    { role: "user" as const, content: request },
    { role: "assistant" as const, content: askCity },
    { role: "user" as const, content: city },
    { role: "assistant" as const, content: askDay },
  ];
  const main = "Will it rain next week?";
  expect(weatherRequest("Tomorrow.", chain(rainPlan, "Seattle"))).toBeUndefined();
  expect(weatherRequest("Tomorrow.", chain(main, "123 Main Street"))).toBeUndefined();
  expect(weatherRequest("Tomorrow.", chain(main, "my school"))).toBeUndefined();
  expect(weatherRequest("Book tomorrow.", chain(main, "Seattle"))).toBeUndefined();
  expect(weatherRequest("Tomorrow.", chain(main, "Seattle"))).toBe(main);
});
it.each([
  "37.782, -122.42",
  "https://maps.apple.com/?q=Seattle",
  "42 Main Street",
  "San Francisco",
  "here",
])("refuses a fabricated or private place — %s", async (place) => {
  use(place);
  expect(await converse(question, ctx)).toBe(askCity);
  expect(lookup).not.toHaveBeenCalled();
});
it("keeps a private pin out of both planner and research", async () => {
  await converse("Will it rain at 37.77491, -122.41941?", ctx);
  expect(plan).not.toHaveBeenCalled();
  expect(lookup).not.toHaveBeenCalled();
});
it.each([
  report("Seattle museum hours tomorrow are 10 to 5."),
  report("A 30% chance of rain tomorrow in Portland."),
  report("Seattle has a 30% chance of rain today."),
  report("Seattle rainfall is usually high in December."),
  report("Seattle has rain today. No data for tomorrow."),
  report("Seattle raincoat sale tomorrow."),
  report("Seattle has a 30% chance of rain tomorrow.", ""),
  report("Seattle has a 30% chance of rain tomorrow.", "https://127.0.0.1"),
  report(
    "Seattle has a 30% chance of rain tomorrow.",
    "https://maps.google.com/?q=37.771,-122.42",
  ),
  { status: "transient" as const, text: "Temporary error" },
])(
  "changes source strategy after an unsupported observation %#",
  async (first) => {
    use("Seattle");
    lookup.mockResolvedValueOnce(first).mockResolvedValueOnce(forecast);
    expect(await converse(question, ctx)).toBe(forecast.text);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(lookup.mock.calls[1][0]).toMatch(
      /Seattle tomorrow official weather service/,
    );
  },
);
it("observes a single lookup budget after an uncited answer", async () => {
  use("Seattle");
  lookup.mockResolvedValueOnce(report("Seattle has rain tomorrow.", ""));
  expect(await converse(question + " Only one search.", ctx)).toBe(noForecast);
  expect(lookup).toHaveBeenCalledTimes(1);
});
it("does not bypass an exhausted budget", async () => {
  use("Seattle");
  lookup.mockResolvedValueOnce({
    status: "blocked",
    text: "Daily limit reached.",
  });
  expect(await converse(question, ctx)).toBe("Daily limit reached.");
  expect(lookup).toHaveBeenCalledTimes(1);
});
it("keeps a one-search limit across a city clarification and explains the gap", async () => {
  exchange("Will it rain tomorrow? Only one search.", askCity);
  use("Seattle");
  lookup.mockResolvedValueOnce({ status: "unverified", text: "No citation." });
  expect(await converse("Seattle, thanks.", ctx)).toBe(noForecast);
  expect(lookup).toHaveBeenCalledTimes(1);
});
it("does not trust a bare forecast even on a direct question", async () => {
  say("It’s definitely going to rain in Seattle tomorrow.");
  say("It could rain.");
  expect(await converse(question, ctx)).toBe(noForecast);
});
it("recovers a missed lookup by requesting weather evidence without repeating the guess", async () => {
  say("It's definitely going to rain in Seattle tomorrow.");
  use("Seattle");
  lookup.mockResolvedValueOnce(forecast);
  expect(await converse(question, ctx)).toBe(forecast.text);
  expect(plan.mock.calls[0][3]).toBe(false);
  expect(plan.mock.calls[1][3]).toBe(true);
  expect(JSON.stringify(plan.mock.calls[1][1])).not.toContain("definitely");
});
it("keeps a named time window when checking evidence", async () => {
  const evening = report("Seattle has a chance of rain tomorrow evening.");
  use("Seattle");
  lookup.mockResolvedValueOnce(forecast).mockResolvedValueOnce(evening);
  expect(await converse("Will it rain in Seattle tomorrow evening?", ctx)).toBe(
    evening.text,
  );
});

const alternative = "https://www.accuweather.com/Seattle";
const compare = question + " Can you check a second source and compare?";
const higher = report(
  "Seattle has a 70% chance of rain tomorrow.",
  alternative,
);

it("weighs a close decision on its own and keeps estimates tied to the original sources", async () => {
  use("Seattle");
  lookup
    .mockResolvedValueOnce(report("Seattle has a 50% chance of rain tomorrow."))
    .mockResolvedValueOnce(higher);
  const reply = await converse(question, ctx);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup.mock.calls[1][0]).toMatch(
    /Seattle tomorrow AccuWeather rain chance/,
  );
  expect(reply).toMatch(/differ by 20 percentage points/);
  expect(reply).toMatch(/National Weather Service.*50%/);
  expect(reply).toMatch(/AccuWeather.*70%/);
  expect(reply).not.toMatch(/60%/);
  expect(reply.split("\n").slice(-2)).toEqual([cite, alternative]);
  expect(plan).toHaveBeenCalledTimes(1);
});

it("sticks to one credible estimate when the question is just a factual lookup", async () => {
  const first = report("Seattle has a 50% chance of rain tomorrow.");
  use("Seattle");
  lookup.mockResolvedValueOnce(first);
  expect(await converse("Will it rain in Seattle tomorrow?", ctx)).toBe(
    first.text,
  );
  expect(lookup).toHaveBeenCalledTimes(1);
});

it("keeps a comparison and calendar day through the scheduled Seattle test clarification", async () => {
  const original =
    "Should I bring an umbrella on December 15, 2026? Compare two independent rain forecasts for the same period and tell me if they disagree.";
  exchange(original, askCity);
  use("Seattle");
  lookup
    .mockResolvedValueOnce(
      report("Seattle on December 15, 2026 has a 20% chance of rain."),
    )
    .mockResolvedValueOnce(
      report(
        "Seattle on December 15, 2026 has a 65% chance of rain.",
        alternative,
      ),
    );
  const reply = await converse("Seattle.", ctx);
  expect(reply).toMatch(/45 percentage points/);
  expect(reply).toMatch(/bring an umbrella/i);
  expect(lookup.mock.calls.map(([q]) => q)).toEqual([
    expect.stringMatching(/^Seattle December 15, 2026 local weather/),
    expect.stringMatching(/^Seattle December 15, 2026 AccuWeather/),
  ]);
});

it("keeps the one cited Seattle forecast after a missing citation and a short month", async () => {
  const request =
    "Should I bring an umbrella on December 15, 2026? Compare two independent rain forecasts for the same period and tell me if they disagree.";
  exchange(request, askCity);
  use("Seattle");
  const fact = "Seattle on Dec 15, 2026 has a 5% chance of rain.";
  lookup
    .mockResolvedValueOnce({ status: "unverified", text: "No citation." })
    .mockResolvedValueOnce(report(fact));
  const reply = await converse("Seattle.", ctx);
  expect(reply).toContain(fact);
  expect(reply).toContain("only one forecast");
  expect(reply).toContain(cite);
  expect(reply).not.toMatch(/percentage points|forecasts disagree/);
  expect(lookup).toHaveBeenCalledTimes(2);
});

it.each([
  ["Dec. 15, 2026", "December 15, 2026"],
  ["September 9", "Sept. 09"],
  ["Jan 8", "JANUARY 8"],
])("accepts equivalent dates in a day clarification for %s", async (date, printed) => {
  exchange("Will it rain in Seattle on Friday or Saturday?", askDay);
  use("Seattle");
  const result = report(`Seattle on ${printed} has a 5% chance of rain.`);
  lookup.mockResolvedValueOnce(result);
  expect(await converse(date, ctx)).toBe(result.text);
  expect(lookup).toHaveBeenCalledTimes(1);
});

it.each(["Dec 1, 2026", "Dec 15, 2025", "Dec 15", "Nov 15, 2026"])(
  "does not use %s for a different explicit date",
  async (printed) => {
    use("Seattle");
    lookup.mockResolvedValue(report(`Seattle on ${printed} has a 5% chance of rain.`));
    expect(await converse("Will it rain in Seattle on December 15, 2026?", ctx)).toBe(noForecast);
    expect(lookup).toHaveBeenCalledTimes(2);
  },
);

it("does not compute a difference from multiple abbreviated dates", async () => {
  use("Seattle");
  lookup
    .mockResolvedValueOnce(report("Seattle Dec 15, 2026 dry. Dec 16, 2026 has a 75% chance of rain."))
    .mockResolvedValueOnce(report("Seattle on December 15, 2026 has a 5% chance of rain.", alternative));
  const reply = await converse("Compare two Seattle rain forecasts for December 15, 2026.", ctx);
  expect(reply).not.toMatch(/percentage points|forecasts disagree/);
  expect(reply).toContain("5%");
  expect(lookup).toHaveBeenCalledTimes(2);
});

it("seeks an official source after an uncertain commercial estimate", async () => {
  use("Seattle");
  lookup
    .mockResolvedValueOnce(
      report("Seattle may have showers tomorrow.", alternative),
    )
    .mockResolvedValueOnce(forecast);
  const reply = await converse(question, ctx);
  expect(lookup.mock.calls[1][0]).toMatch(/official weather service/);
  expect(reply).toContain("may have showers");
  expect(reply).toContain("30%");
  expect(reply).not.toMatch(/percentage points|same chance/);
});

it("does not quote a user's competing number as evidence or send it to another provider", async () => {
  use("Seattle");
  lookup.mockResolvedValueOnce(forecast).mockResolvedValueOnce(higher);
  const reply = await converse(
    "My app says 90%. Will it rain in Seattle tomorrow?",
    ctx,
  );
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(reply).toMatch(/40 percentage points/);
  expect(reply + JSON.stringify(lookup.mock.calls)).not.toMatch(/90|my app/i);
});

it("recognizes matching probabilities from distinct forecast publishers", async () => {
  use("Seattle");
  lookup
    .mockResolvedValueOnce(forecast)
    .mockResolvedValueOnce(
      report("Seattle rain chance tomorrow is 30 percent.", alternative),
    );
  expect(await converse(compare, ctx)).toMatch(/same chance of rain/);
});

it("asks the second publisher about the narrower period supported by the first", async () => {
  use("Seattle");
  lookup
    .mockResolvedValueOnce(
      report("Seattle tomorrow afternoon has a 25% chance of rain."),
    )
    .mockResolvedValueOnce(
      report(
        "Seattle tomorrow afternoon has a 60% chance of rain.",
        alternative,
      ),
    );
  const reply = await converse(compare, ctx);
  expect(lookup.mock.calls[1][0]).toMatch(
    /Seattle tomorrow afternoon AccuWeather/,
  );
  expect(reply).toContain("35 percentage points");
});

it("recognizes opposing rain forecasts without inventing probabilities", async () => {
  use("Seattle");
  lookup
    .mockResolvedValueOnce(report("Seattle tomorrow will stay dry."))
    .mockResolvedValueOnce(
      report("Rain is expected in Seattle tomorrow.", alternative),
    );
  const reply = await converse(compare, ctx);
  expect(reply).toContain("forecasts disagree about rain");
  expect(reply).not.toMatch(/%|percentage points/);
});

it("checks a conflicting forecast mentioned in passing without quoting the user in the lookup", async () => {
  use("Seattle");
  lookup
    .mockResolvedValueOnce(report("Rain is expected in Seattle tomorrow."))
    .mockResolvedValueOnce(
      report("Seattle tomorrow will stay dry.", alternative),
    );
  const reply = await converse("My app says no rain. " + question, ctx);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(JSON.stringify(lookup.mock.calls)).not.toMatch(/app says|no rain/i);
  expect(reply).toContain("forecasts disagree about rain");
});

it.each([
  ["Only one search.", "50%"],
  ["Only one source.", "55%"],
  ["Just 1 lookup.", "48%"],
  ["Don't compare sources.", "60%"],
])(
  "respects a one-source limit even on a close decision — %s",
  async (limit, value) => {
    use("Seattle");
    lookup.mockResolvedValueOnce(
      report("Seattle has a " + value + " chance of rain tomorrow."),
    );
    expect(await converse(question + " " + limit, ctx)).toContain(value);
    expect(lookup).toHaveBeenCalledTimes(1);
  },
);

it.each([
  { status: "blocked" as const, text: "Quota reached." },
  { status: "transient" as const, text: "Timeout." },
  { status: "unverified" as const, text: "Unknown." },
  report("Portland has a 70% chance of rain tomorrow.", alternative),
  report("Seattle has a 70% chance of rain today.", alternative),
  report("Seattle has a 70% chance of rain tomorrow.", "https://127.0.0.1/"),
])(
  "retains the first cited forecast when the second is unusable %#",
  async (second) => {
    use("Seattle");
    lookup.mockResolvedValueOnce(forecast).mockResolvedValueOnce(second);
    const reply = await converse(compare, ctx);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(reply).toContain("30%");
    expect(reply).toContain("only one forecast");
    expect(reply.endsWith(cite)).toBe(true);
    expect(reply).not.toMatch(/70%|agree|percentage points|Portland/);
  },
);

it("shares the lookup ceiling with recovery from a missing first result", async () => {
  use("Seattle");
  lookup
    .mockRejectedValueOnce(Error("private network error"))
    .mockResolvedValueOnce(higher);
  const reply = await converse(compare, ctx);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(reply).toContain("only one forecast");
  expect(reply).toContain("70%");
  expect(reply).not.toContain("private");
});

it.each([
  report(
    "Seattle rain chance tomorrow is 70%.",
    "https://www.weather.gov/seattle",
  ),
  report("Seattle rain chance tomorrow is 70%.", "https://www.noaa.gov/rain"),
  report("The NWS gives Seattle a 70% chance of rain tomorrow.", alternative),
  report("Seattle rain chance tomorrow is 70%.", alternative + "\n" + cite),
])(
  "does not count an overlapping publisher as a second opinion %#",
  async (second) => {
    use("Seattle");
    lookup.mockResolvedValueOnce(forecast).mockResolvedValueOnce(second);
    const reply = await converse(compare, ctx);
    expect(reply).toMatch(/share a source/);
    expect(reply).not.toMatch(/percentage points|same chance/);
  },
);

it("checks an unfamiliar publisher without claiming it is independent", async () => {
  use("Seattle");
  lookup
    .mockResolvedValueOnce(
      report(
        "Seattle has a 30% chance of rain tomorrow.",
        "https://weather.gov.example.org/Seattle",
      ),
    )
    .mockResolvedValueOnce(higher);
  const reply = await converse(question, ctx);
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(reply).toContain("couldn’t confirm");
  expect(reply).not.toMatch(/National Weather Service|percentage points/);
});

it.each([
  "Seattle tomorrow morning has a 70% chance of rain.",
  "Seattle tomorrow has a 70% chance of rain after 6 pm.",
  "Seattle tomorrow has a 30–70% chance of rain.",
  "Seattle has rain tomorrow with 70% humidity.",
  "Seattle tomorrow has a 70% chance of snow and rain.",
  "Seattle tomorrow has a 70% chance of rain and 20% chance of hail.",
  "Seattle has a 70% chance of rain today. Tomorrow looks dry.",
  "Seattle tomorrow has a chance of rain, with 70% of the sky covered by clouds.",
])("avoids comparing incompatible or ambiguous numbers — %s", async (text) => {
  use("Seattle");
  lookup
    .mockResolvedValueOnce(forecast)
    .mockResolvedValueOnce(report(text, alternative));
  const reply = await converse(compare, ctx);
  expect(reply).toMatch(/couldn’t (?:match|compare)/);
  expect(reply).not.toMatch(/percentage points|same chance/);
});
