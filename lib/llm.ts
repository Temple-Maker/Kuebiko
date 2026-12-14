// Pluggable LLM. Default: OpenAI. Set LLM_PROVIDER=anthropic, or point LLM_BASE_URL at any
// OpenAI-compatible endpoint (OpenRouter, Groq, vLLM, Ollama...).
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { config } from "./config";
import { astraModel } from "./autonomy/planner-settings.mjs";

// Native Responses calls share the same reasoning budget as the assistant.
// Leave custom providers and explicit legacy settings unchanged.
export function modelOptions(maxOutputTokens?: number) {
  const nativeAstra = config.llm.provider === "openai" &&
    !process.env.LLM_BASE_URL && config.llm.model === astraModel;
  if (!nativeAstra)
    return { model: model(), ...(maxOutputTokens ? { maxOutputTokens } : {}) };
  return {
    model: model(),
    maxOutputTokens: Math.max(maxOutputTokens ?? 0, 4096),
    providerOptions: {
      openai: {
        reasoningEffort: "medium",
        reasoningSummary: null,
        textVerbosity: "low",
        store: false,
        parallelToolCalls: false,
      },
    },
  };
}

export function model() {
  const { provider, model: name } = config.llm;
  if (provider === "anthropic") return createAnthropic()(name);
  if (provider === "openai") {
    const baseURL = process.env.LLM_BASE_URL;
    // OpenAI itself uses the Responses API; compatible gateways get Chat Completions.
    return baseURL ? createOpenAI({ baseURL, apiKey: process.env.LLM_API_KEY || process.env.OPENAI_API_KEY }).chat(name) : createOpenAI()(name);
  }
  throw new Error(`Unknown LLM_PROVIDER "${provider}". Use "openai" or "anthropic", or add yours in lib/llm.ts.`);
}
