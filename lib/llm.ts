// Pluggable LLM. Default: OpenAI. Set LLM_PROVIDER=anthropic, or point LLM_BASE_URL at any
// OpenAI-compatible endpoint (OpenRouter, Groq, vLLM, Ollama...).
import { createOpenAI } from "@ai-sdk/openai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { config } from "./config";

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
