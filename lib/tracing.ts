// traceroot tracing. One root span per chore run; every LLM call and Notte tool call nests under it.
// Without TRACEROOT_API_KEY everything here is a no-op and runs still keep a local step log.
// Docs: https://traceroot.ai/docs · https://docs.notte.cc/integrations/traceroot
import { TraceRoot, observe as trObserve, updateCurrentSpan, updateCurrentTrace, getCurrentTraceId, type ObserveOptions } from "@traceroot-ai/traceroot";
import { registerTelemetry } from "ai";
import { OpenTelemetry } from "@ai-sdk/otel";
import { config } from "./config";

let started = false;
export function initTracing() {
  if (started) return;
  started = true;
  if (!config.traceroot.enabled) return;
  TraceRoot.initialize({ instrumentModules: {} });
  // AI SDK model calls (prompt, tool calls, tokens, cost) become spans too.
  registerTelemetry(new OpenTelemetry({ usage: true }));
}

export { updateCurrentSpan, updateCurrentTrace, getCurrentTraceId };

/** traceroot's observe() when tracing is on, a plain call when it's off. */
export function observe<A extends unknown[], T>(opts: ObserveOptions, fn: (...args: A) => T | Promise<T>, ...args: A): Promise<T> {
  return config.traceroot.enabled ? trObserve(opts, fn, ...args) : Promise.resolve(fn(...args));
}

export async function flushTraces() {
  if (config.traceroot.enabled) await TraceRoot.flush().catch(() => {});
}

/** Pull a finished trace back from traceroot so the agent can read it (see lib/agent/learn.ts). */
export async function fetchTrace(traceId: string): Promise<unknown | undefined> {
  if (!config.traceroot.enabled) return undefined;
  const host = process.env.TRACEROOT_HOST_URL ?? "https://app.traceroot.ai";
  const res = await fetch(`${host}/api/v1/public/traces/${traceId}?fields=full`, {
    signal:AbortSignal.timeout(3500), headers: { Authorization: `Bearer ${process.env.TRACEROOT_API_KEY}` },
  }).catch(()=>undefined);
  return res?.ok ? res.json().catch(()=>undefined) : undefined;
}
