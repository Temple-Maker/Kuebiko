import { expect, it, vi } from "vitest";
import { orderedSpans, recap } from "@/lib/agent/recap";
import type { Run } from "@/lib/store";
import { fetchTrace } from "@/lib/tracing";
vi.mock("@/lib/tracing", () => ({ fetchTrace: vi.fn() }));
const run: Run = {
  id: "run_1",
  userId: "me",
  choreId: "pay-therapy-bill",
  status: "succeeded",
  startedAt: "",
  traceId: "t",
  steps: [
    { tool: "opened", input: null, output: "Opened the provider.", at: "" },
    { tool: "fill", input: null, output: "private value", at: "" },
    { tool: "verified", input: null, output: "Paid $45.", at: "" },
  ],
};
it("orders only narrative spans and rejects incomplete or unrelated traceroot data", async () => {
  vi.mocked(fetchTrace).mockResolvedValue({
    trace_id: "t",
    trace_url: "https://app.traceroot.ai/example",
    spans: [
      { name: "florence.verified", output: "Paid $45.", span_start_time: "3" },
      {
        name: "browser.snapshot",
        output: "private value",
        span_start_time: "2",
        cost: 0.02,
      },
      {
        name: "florence.opened",
        output: "Opened the provider.",
        span_start_time: "1",
      },
    ],
  });
  const result = await recap(run, "run cost");
  expect(result).toContain("$0.02000. Opened the provider. Paid $45.");
  expect(result).not.toContain("private");
  expect(result).toContain("https://app.traceroot.ai/example");
  vi.mocked(fetchTrace).mockResolvedValue({ trace_id: "other", spans: [] });
  expect(await recap(run, "why")).toContain("Opened the provider. Paid $45.");
});

it("orders whole seconds before fractional seconds from the same clock tick", () => {
  const spans = orderedSpans([
    { name: "verified", span_start_time: "2026-12-13T20:15:28.948000Z" },
    { name: "review", span_start_time: "2026-12-13T20:15:28.469000Z" },
    { name: "opened", span_start_time: "2026-12-13T20:15:28Z" },
  ]);
  expect(spans.map((s) => s.name)).toEqual(["opened", "review", "verified"]);
});
