// Also mounted read-only in the isolated Node browser worker. No SDK or
// host configuration is imported into that worker. The site cannot choose
// a model, endpoint, budget or reasoning effort.
export const astraModel = "gpt-6.3-astra";

export function plannerSettings(maxTokens = 900, browser = false) {
  const model = process.env.KUEBIKO_PLANNER_MODEL ?? astraModel;
  if (model === astraModel) {
    // Reasoning and visible output share one limit. Retain short replies,
    // but allow room for planning before a tool call or final answer.
    return {
      timeoutMs: 40_000,
      request: {
        model,
        reasoning: { effort: "medium" },
        text: { verbosity: "low" },
        max_output_tokens: Math.max(4096, maxTokens),
      },
    };
  }
  if (model !== "gpt-5.4-mini") throw Error("Unsupported planner model");
  return {
    timeoutMs: browser ? 19_000 : 20_000,
    request: { model, reasoning: { effort: "low" }, max_output_tokens: maxTokens },
  };
}
