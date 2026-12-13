import { config } from "../config";
import { fetchTrace } from "../tracing";
import type { Run } from "../store";
type Span = {
  name: string;
  output?: string;
  cost?: number;
  span_start_time: string;
};
type Trace = { trace_id: string; trace_url?: string; spans: Span[] };
// A full second can be returned without a fractional part. Sorting ISO strings
// directly places "...28Z" after "...28.400000Z".
export function orderedSpans(spans: readonly Span[]) {
  return [...spans].sort(
    (a, b) => Date.parse(a.span_start_time) - Date.parse(b.span_start_time),
  );
}
const useful = new Set([
  "primitive",
  "opened",
  "bills",
  "review",
  "asked",
  "approved",
  "verified",
  "stopped",
]);
const safe = (s: string) =>
  s
    .replace(/(?:\d[ -]*){13,19}/g, "[redacted]")
    .replace(/\b(?:sk-|whsec_|Bearer )\S+/gi, "[redacted]")
    .slice(0, 220);
export async function recap(run: Run, question: string): Promise<string> {
  const remote =
    run.traceId && !run.traceId.startsWith("local-")
      ? ((await fetchTrace(run.traceId)) as Trace | undefined)
      : undefined;
  const trace =
    remote?.trace_id === run.traceId && Array.isArray(remote?.spans)
      ? remote
      : undefined;
  const local = run.steps
    .filter((s) => useful.has(s.tool) && typeof s.output === "string")
    .map((s) => String(s.output));
  // Only display our purpose-written narrative spans. Cross-check against
  // the write-ahead event log so partial ingestion cannot hide a refusal.
  const spans = orderedSpans(trace?.spans || []);
  const messages = spans
    .filter(
      (s) => s.name.startsWith("florence.") && useful.has(s.name.slice(9)),
    )
    .map((s) => {
      try {
        return JSON.parse(s.output || "");
      } catch {
        return s.output;
      }
    });
  const steps =
    JSON.stringify(messages) === JSON.stringify(local) ? messages : local;
  let result =
    steps.map(safe).join(" ") ||
    "I don’t have a verified billing history for that run yet.";
  if (/cost|expensive|spend/i.test(question)) {
    const costs = spans
      .map((s) => s.cost)
      .filter((c): c is number => typeof c === "number" && Number.isFinite(c));
    const usage = costs.length
      ? "Trace costs totaled $" +
        costs.reduce((n, c) => n + c, 0).toFixed(5) +
        "."
      : run.modelUsd !== undefined
        ? "Estimated model cost was $" + run.modelUsd.toFixed(5) + "."
        : run.mode === "chrome" && !run.modelUsed
          ? "Local Chrome used $0 in model calls."
          : "Model costs aren’t available.";
    result = usage + " " + result;
  }
  let link = new URL(
    run.viewKey ? "/watch/" + run.viewKey : "/?activity=" + run.id,
    config.appUrl,
  ).href;
  try {
    const url = new URL(trace?.trace_url || "");
    if (
      url.origin ===
      new URL(process.env.TRACEROOT_HOST_URL || "https://app.traceroot.ai")
        .origin
    )
      link = url.href;
  } catch {}
  return result + " Steps " + link;
}
