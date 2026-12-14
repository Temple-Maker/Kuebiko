// No agent instructions, chat, page text, tool arguments, answers or credentials
// in trace spans. Only aggregate usage and fixed operation names leave this file.
import { z } from "zod";
import { initTracing, observe } from "../tracing";
import { plannerSettings } from "./planner-settings.mjs";
export type Turn =
  | { role: "assistant" | "user"; content: string }
  | { type: "function_call"; name: string; arguments: string; call_id: string }
  | { type: "function_call_output"; output: string; call_id: string };
export function capability(
  name: string,
  description: string,
  fields: Record<string, string | string[]>,
) {
  return {
    type: "function" as const,
    name,
    description,
    strict: true,
    parameters: {
      type: "object",
      additionalProperties: false,
      required: Object.keys(fields),
      properties: Object.fromEntries(
        Object.entries(fields).map(([key, desc]) => [
          key,
          typeof desc === "string"
            ? { type: "string", description: desc }
            : { type: "string", enum: desc },
        ]),
      ),
    },
  };
}
const response = z.object({
  status: z.literal("completed"),
  output: z.array(z.object({ type: z.string() }).passthrough()),
  usage: z.object({ input_tokens: z.number(), output_tokens: z.number() }),
});
export async function think(
  instructions: string,
  input: Turn[],
  tools: ReturnType<typeof capability>[],
  forBrowser = false,
  maxTokens = 900,
) {
  if (!process.env.OPENAI_API_KEY) throw Error("No planner");
  const settings = plannerSettings(maxTokens);
  const r = await fetch("https://api.openai.com/v1/responses", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(settings.timeoutMs),
    headers: {
      "content-type": "application/json",
      Authorization: "Bearer " + process.env.OPENAI_API_KEY,
    },
    body: JSON.stringify({
      ...settings.request,
      store: false,
      instructions,
      input,
      tools,
      tool_choice: forBrowser ? "required" : "auto",
      parallel_tool_calls: false,
    }),
  });
  if (!r.ok) throw Error("Planner unavailable");
  const data = response.parse(await r.json());
  const calls = data.output.filter((x) => x.type === "function_call");
  // Intermediate progress messages must never be sent as the final answer.
  const message = data.output.find(
    (x) => x.type === "message" && x.phase === "final_answer",
  ) ?? data.output.find((x) => x.type === "message" && x.phase == null);
  if (calls.length > 1) throw Error("Ambiguous plan");
  const call = calls.length
    ? z
        .object({
          type: z.literal("function_call"),
          call_id: z.string(),
          name: z.string(),
          arguments: z.string(),
        })
        .parse(calls[0])
    : undefined;
  const text = message
    ? z
        .array(z.object({ type: z.literal("output_text"), text: z.string() }))
        .parse(message.content)
        .map((m) => m.text)
        .join("\n")
        .trim()
    : "";
  if (!call && !text) throw Error("No result");
  if (call && !tools.some((t) => t.name === call.name))
    throw Error("Invalid tool");
  return {
    text,
    call,
    usage: data.usage,
    args: call
      ? z
          .record(z.string(), z.string().max(1600))
          .parse(JSON.parse(call.arguments))
      : {},
  };
}
// Emitting telemetry must never execute a side effect a second time.
export async function metric(
  name: string,
  fields: Record<string, string | number | boolean>,
  sessionId?: string,
) {
  try {
    initTracing();
    await observe(
      { name: "assistant." + name, type: "tool", sessionId },
      () => fields,
    );
  } catch {}
}
