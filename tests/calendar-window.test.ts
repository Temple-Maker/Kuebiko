import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/chat/route";
import { think, type Turn } from "@/lib/autonomy/model";
import { config } from "@/lib/config";
import { read } from "@/lib/store";

// Use the actual chat route, stored conversation, tool loop and slot parser.
// The planner selects only aliases. Every displayed time comes from a read.
vi.mock(import("@/lib/autonomy/model"), async (original) => ({
  ...(await original()),
  think: vi.fn(),
  metric: vi.fn(),
}));

const calendars = new Map([
  ["cedar", []],
  ["juniper", ["10:30"]],
  ["maple", ["09:00", "10:00", "11:00", "16:30"]],
]);
const reads: string[] = [];

beforeEach(() => {
  const { dataDir } = config;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "calendar-window-"));
  config.dataDir = tmp;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T18:00:00Z"));
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("OPENAI_API_KEY", "offline");
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_CAL_EVENT", undefined);
  vi.stubEnv("KUEBIKO_SITES", "{}");
  vi.stubEnv(
    "KUEBIKO_SCHEDULES",
    JSON.stringify({
      "Cedar Studio": "cedar/intro",
      "Juniper Studio": "juniper/intro",
      "Maple Studio": "maple/intro",
    }),
  );
  reads.length = 0;
  const unexpected: string[] = [];
  vi.stubGlobal("fetch", async (target: URL | string, init?: RequestInit) => {
    const url = new URL(target);
    const name = url.searchParams.get("username") || "";
    const times = calendars.get(name);
    if (
      init?.method !== "GET" ||
      url.origin !== "https://api.cal.com" ||
      url.pathname !== "/v2/slots" ||
      url.searchParams.get("eventTypeSlug") !== "intro" ||
      !times
    ) {
      unexpected.push(String(url));
      throw Error("Offline");
    }
    reads.push(name);
    const slots = times.map((time) => "2026-12-17T" + time + ":00-08:00");
    return Response.json({
      status: "success",
      data: slots.length ? { "2026-12-17": slots } : {},
    });
  });
  return () => {
    vi.resetAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    config.dataDir = dataDir;
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(unexpected).toEqual([]);
  };
});

async function ask(text: string, ...aliases: string[]) {
  vi.setSystemTime(Date.now() + 1000);
  const evidence: string[] = [];
  let history: Turn[] | undefined;
  vi.mocked(think).mockImplementation(async (_, input) => {
    history ??= structuredClone(input);
    const last = input.at(-1);
    if (last && "output" in last) evidence.push(last.output);
    const usage = { input_tokens: 10, output_tokens: 5 };
    const alias = aliases.shift();
    if (!alias) {
      const text = evidence.at(-1)?.split("\n").slice(0, 2).join("\n") ?? "";
      return { text, usage, args: {}, call: undefined };
    }
    const args = { alias };
    return {
      text: "",
      usage,
      args,
      call: {
        type: "function_call",
        name: "availability",
        call_id: alias.split(" ")[0],
        arguments: JSON.stringify(args),
      },
    };
  });
  const response = await POST(
    new Request("https://example.invalid/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text }),
    }),
  );
  expect(response.status).toBe(200);
  const { reply } = await response.json();
  return { reply, history, evidence };
}

it("recognizes a saved calendar when a day follows the provider name", async () => {
  const { reply } = await ask(
    "Check availability for Maple Studio on Thursday.",
    "Maple Studio",
  );
  expect(reads).toEqual(["maple"]);
  expect(reply).toMatch(/Maple Studio[\s\S]*Thu.*9:00 AM/);
});

it("rechecks the named alternative and applies a revised time before limiting the results", async () => {
  const first = await ask(
    "Check availability for Cedar Studio on Thursday. If it's full, check Juniper Studio instead. Don't book.",
    "Cedar Studio",
    "Juniper Studio",
  );
  expect(first.evidence[0]).toMatch(/no (?:matching )?openings/i);
  expect(first.reply).toContain("10:30 AM");
  const other = await ask(
    "Check availability for Maple Studio.",
    "Maple Studio",
  );
  expect(other.reply).toContain("9:00 AM");
  expect(other.reply).not.toContain("4:30 PM");

  const revised = await ask(
    "Actually, I'm only free Thursday after 3 PM. Any openings then?",
    "Maple Studio",
  );
  expect(JSON.stringify(revised.history)).toMatch(
    /Cedar Studio.*Juniper Studio.*Maple Studio.*after 3 PM/,
  );
  expect(reads).toEqual(["cedar", "juniper", "maple", "maple"]);
  expect(revised.evidence[0]).toContain("4:30 PM");
  expect(revised.evidence[0]).not.toMatch(/(?:9|10|11):00 AM/);
  expect(revised.reply).toMatch(/Maple Studio[\s\S]*Thu.*4:30 PM/);
  expect(read().approvals).toEqual([]);
  expect(read().runs).toEqual([]);
});
