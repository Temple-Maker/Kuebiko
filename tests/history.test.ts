import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { converse } from "@/lib/autonomy/assistant";
import { think } from "@/lib/autonomy/model";
import { config } from "@/lib/config";
import { handleProfileText, profileContext } from "@/lib/personal/profile";
import { update, type Message } from "@/lib/store";

vi.mock(import("@/lib/autonomy/model"), async (original) => ({
  ...(await original()),
  think: vi.fn(),
  metric: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
  const { dataDir } = config;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-history-"));
  config.dataDir = tmp;
  vi.stubEnv("KUEBIKO_SITES", "{}");
  const network = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T20:00:00Z"));
  vi.mocked(think).mockResolvedValue({
    text: "Which neighborhood?",
    usage: { input_tokens: 10, output_tokens: 3 },
    call: undefined,
    args: {},
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    config.dataDir = dataDir;
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

function log(
  direction: Message["direction"],
  text: string,
  channel: Message["channel"] = "console",
) {
  vi.setSystemTime(Date.now() + 1_000);
  update((db) => {
    db.messages.push({
      id: String(db.messages.length),
      channel,
      direction,
      at: new Date().toISOString(),
      text,
    });
  });
}

// Each route records the user's words before the planner runs.
async function plan(text: string, by: "web" | "photon" = "web") {
  log("in", text, by === "web" ? "console" : "photon");
  await converse(text, { by });
  expect(think).toHaveBeenCalledTimes(1);
  const [system, input] = vi.mocked(think).mock.calls[0];
  expect(input.at(-1)).toEqual({ role: "user", content: text });
  expect(JSON.stringify(input).split(text)).toHaveLength(2);
  return { system, input };
}

it.each(["Actually, I prefer museums now.", "My budget is $40 per person."])(
  "keeps the outing goal without replaying an old preference when told %s",
  async (text) => {
    log("in", "I like jazz. Plan a Saturday outing.");
    log("out", "Try a jazz bar.");
    const { input } = await plan(text);
    expect(JSON.stringify(input)).toContain("Plan a Saturday outing");
    expect(JSON.stringify(input)).not.toMatch(/jazz/i);
  },
);

it("drops superseded budget declarations and assistant echoes on later turns", async () => {
  const web = { by: "web" };
  for (const text of [
    "My budget is $80 per person.",
    "My budget is $40 per person.",
  ]) {
    log("in", text);
    handleProfileText(text, web);
    log("out", text.includes("$80") ? "Let's work with $80." : "Which city?");
  }
  const { system, input } = await plan("Seattle.");
  expect(system).toContain("$40");
  expect(JSON.stringify([system, input])).not.toContain("$80");
  expect(input).toContainEqual({ role: "assistant", content: "Which city?" });
});

it.each(["web", "photon"] as const)(
  "uses a shared forget boundary while preserving later %s clarifications",
  async (by) => {
    const channel = by === "web" ? "console" : "photon";
    const web = { by: "web" };
    handleProfileText("I like jazz", web);
    expect(profileContext().join(" ")).toMatch(/jazz/i);
    log("in", "Plan a trip to Portland.", channel);
    log("in", "I like jazz.", channel);
    log("out", "Try the jazz bar in Portland.", channel);
    const forget = "Forget that I like jazz";
    log("in", forget);
    log("out", handleProfileText(forget, web)!);
    expect(profileContext()).toEqual([]);
    log("in", "Find an indoor activity.", channel);
    log("out", "Which city?", channel);
    const { system, input } = await plan("Seattle.", by);
    expect(JSON.stringify([system, input])).not.toMatch(/jazz|Portland/i);
    expect(input).toContainEqual({
      role: "user",
      content: "Find an indoor activity.",
    });
    expect(input).toContainEqual({ role: "assistant", content: "Which city?" });
  },
);

it("keeps conversational context without reusing form answers, mailbox data or links", async () => {
  log("in", "Answer: Casey PrivateMarker");
  log("in", "Read email about private-subject");
  log("out", "Primitive test inbox · private-body");
  log("out", "See https://private-site.example/schedule");
  log("in", "Plan for two on Sunday.");
  log("out", "What time works?");
  const { input } = await plan("Around noon.");
  expect(JSON.stringify(input)).not.toMatch(/private|https?:\/\//i);
  expect(input.slice(-3)).toEqual([
    { role: "user", content: "Plan for two on Sunday." },
    { role: "assistant", content: "What time works?" },
    { role: "user", content: "Around noon." },
  ]);
});

it("keeps a clarification and the goal in a mixed preference message", async () => {
  log("in", "Remember that I prefer mornings. Find a weekend class.");
  log("out", "Would you like painting or pottery?");
  const { input } = await plan("I like the second one.");
  expect(input).toEqual([
    { role: "user", content: "Find a weekend class." },
    { role: "assistant", content: "Would you like painting or pottery?" },
    { role: "user", content: "I like the second one." },
  ]);
});
