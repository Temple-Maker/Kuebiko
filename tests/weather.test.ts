import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { converse } from "@/lib/autonomy/assistant";
import { think, metric } from "@/lib/autonomy/model";
import {
  askCity,
  noForecast,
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
])("does not make a forecast request from %s", (text) => {
  expect(weatherRequest(text, [])).toBeUndefined();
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
