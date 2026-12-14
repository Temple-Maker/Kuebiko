import { beforeEach, expect, it, vi } from "vitest";
import { capability, think, type Turn } from "@/lib/autonomy/model";

const model = "gpt-6.3-astra";
const mini = "gpt-5.4-mini";
const instructions = "Choose an available day.";
const input: Turn[] = [{ role: "user", content: "Check Monday." }];
const tools = [capability("check_day", "Look up availability", { day: "Weekday" })];
const usage = { input_tokens: 34, output_tokens: 12 };
const call = {
  type: "function_call",
  status: "completed",
  name: "check_day",
  call_id: "call_mon",
  arguments: JSON.stringify({ day: "Monday" }),
};
const message = (phase: "commentary" | "final_answer", text: string) => ({
  type: "message",
  status: "completed",
  role: "assistant",
  phase,
  content: [{ type: "output_text", text, annotations: [] }],
});
const progress = message("commentary", "I am checking.");
const answer = message("final_answer", "Monday is available.");
const complete = (...output: unknown[]) =>
  Response.json({ status: "completed", usage, output });
const network = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubEnv("OPENAI_API_KEY", "synthetic-planner-key");
  vi.stubEnv("KUEBIKO_PLANNER_MODEL", model);
  vi.stubGlobal("fetch", network.mockReset().mockRejectedValue(Error("Unexpected request")));
  return () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  };
});

function requestBody() {
  expect(network).toHaveBeenCalledOnce();
  const [url, options] = network.mock.calls[0];
  expect(url).toBe("https://api.openai.com/v1/responses");
  expect(options).toMatchObject({ method: "POST", redirect: "error" });
  return JSON.parse(String(options?.body));
}

it("requires one browser tool and parses its arguments without surfacing progress text", async () => {
  network.mockResolvedValueOnce(complete({ type: "reasoning" }, progress, call));
  const result = await think(instructions, input, tools, true);
  expect(result).toMatchObject({
    text: "",
    call: { type: "function_call", name: call.name, call_id: call.call_id, arguments: call.arguments },
    args: { day: "Monday" },
    usage,
  });
  expect(requestBody()).toMatchObject({
    model, instructions, input, tools,
    store: false,
    reasoning: { effort: "medium" },
    text: { verbosity: "low" },
    max_output_tokens: 4096,
    tool_choice: "required",
    parallel_tool_calls: false,
  });
});

it("allows a conversational final answer and discards commentary", async () => {
  network.mockResolvedValueOnce(complete(progress, answer));
  const result = await think(instructions, input, tools);
  expect(result.text).toBe("Monday is available.");
  expect(result.call).toBeUndefined();
  expect(result.args).toEqual({});
  expect(result.usage).toEqual(usage);
  expect(requestBody()).toMatchObject({
    model,
    store: false,
    reasoning: { effort: "medium" },
    text: { verbosity: "low" },
    max_output_tokens: 4096,
    tool_choice: "auto",
    parallel_tool_calls: false,
  });
});

it("defaults to Astra when no planner override is set", async () => {
  vi.stubEnv("KUEBIKO_PLANNER_MODEL", undefined);
  network.mockResolvedValueOnce(complete(answer));
  await think(instructions, input, tools);
  expect(requestBody()).toMatchObject({ model, reasoning: { effort: "medium" } });
});

it("preserves an explicit mini configuration", async () => {
  vi.stubEnv("KUEBIKO_PLANNER_MODEL", mini);
  network.mockResolvedValueOnce(complete(answer));
  expect((await think(instructions, input, tools)).text).toBe("Monday is available.");
  expect(requestBody()).toMatchObject({
    model: mini,
    store: false,
    reasoning: { effort: "low" },
    max_output_tokens: 900,
    tool_choice: "auto",
    parallel_tool_calls: false,
  });
});

it.each(["gpt-6.3", "gpt-5.4", "GPT-6.3-ASTRA", "unknown/model"])(
  "refuses an unrecognized planner %s before fetching",
  async (configured) => {
    vi.stubEnv("KUEBIKO_PLANNER_MODEL", configured);
    await expect(think(instructions, input, tools)).rejects.toThrow();
    expect(network).not.toHaveBeenCalled();
  },
);

it.each([
  ["provider rejection", () => Response.json({ error: { code: "model_not_found" } }, { status: 400 })],
  ["incomplete response with a call", () => Response.json({ status: "incomplete", usage, output: [call] })],
  ["commentary alone", () => complete(progress)],
  ["duplicate calls", () => complete(call, { ...call, call_id: "second" })],
  ["unknown tool", () => complete({ ...call, name: "other" })],
] as const)("stops on %s without retrying another model", async (_, response) => {
  network.mockResolvedValueOnce(response());
  await expect(think(instructions, input, tools)).rejects.toThrow();
  expect(requestBody().model).toBe(model);
});
