import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { pay } from "@/lib/accounts";
import { plan } from "@/lib/agent/plan";
import { config } from "@/lib/config";
import { ingest } from "@/lib/family/record";
import { modelOptions } from "@/lib/llm";

const astra = "gpt-6.3-astra";
const network = vi.fn<typeof fetch>();
const page = {
  text: "Sign in",
  controls: [{ type: "text", ref: "f0", label: "Email", checked: false, filled: false }],
};
function complete(value: unknown) {
  const message = (phase: string, text: string) => ({
    id: "msg_" + phase, type: "message", role: "assistant", status: "completed", phase,
    content: [{ type: "output_text", text, annotations: [] }],
  });
  return Response.json({
    id: "resp_synthetic", model: astra, status: "completed", created_at: 1_700_000_000,
    output: [
      message("commentary", "Still working."),
      message("final_answer", JSON.stringify(value)),
    ],
    usage: { input_tokens: 31, output_tokens: 12, total_tokens: 43 },
  });
}

beforeEach(() => {
  const { dataDir, llm } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hosted-astra-"));
  config.dataDir = dir;
  config.llm = { provider: "openai", model: astra };
  vi.stubEnv("OPENAI_API_KEY", "synthetic-only");
  vi.stubEnv("LLM_BASE_URL", undefined);
  vi.stubEnv("OPENAI_BASE_URL", undefined);
  vi.stubEnv("FAMILY_OFFLINE", "0");
  vi.stubGlobal("fetch", network.mockReset().mockRejectedValue(Error("Offline")));
  return () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, llm });
    fs.rmSync(dir, { recursive: true, force: true });
  };
});

it("uses Astra by default while preserving explicit model overrides", async () => {
  vi.stubEnv("LLM_MODEL", undefined);
  vi.stubEnv("KUEBIKO_EVAL", undefined);
  vi.resetModules();
  expect((await import("@/lib/config")).config.llm.model).toBe(astra);
  vi.stubEnv("LLM_MODEL", "custom-model");
  vi.resetModules();
  expect((await import("@/lib/config")).config.llm.model).toBe("custom-model");
});

it("uses native Astra Responses for the hosted action and mail schemas", async () => {
  network.mockResolvedValueOnce(complete({ indexes: [0] }))
    .mockResolvedValueOnce(complete({ changes: ["iep"] }));
  const usage = vi.fn();
  expect(await plan(page, pay, true, false, [], usage)).toEqual([{ operation: "email", ref: "f0" }]);
  expect(usage).toHaveBeenCalledWith(31, 12);
  await ingest({
    id: "m1", date: "2026-11-01", from: "office@willowschool.example",
    subject: "Update", body: "IEP meeting Dec 1 at 4:00 PM Pacific",
  }, "test", false);
  expect(network).toHaveBeenCalledTimes(2);
  for (const [i, [url, init]] of network.mock.calls.entries()) {
    expect(String(url)).toBe("https://api.openai.com/v1/responses");
    const request = JSON.parse(String(init?.body));
    expect(request).toMatchObject({
      model: astra, store: false, max_output_tokens: 4096, parallel_tool_calls: false,
      text: { verbosity: "low", format: { type: "json_schema", strict: true,
        schema: { required: [i === 0 ? "indexes" : "changes"] } } },
    });
    expect(request.reasoning).toEqual({ effort: "medium" });
  }
});

it("retains the local action allowlist and keeps offline planning local", async () => {
  await plan(page, pay, false, false, [], vi.fn());
  expect(network).not.toHaveBeenCalled();
  network.mockResolvedValueOnce(complete({ indexes: [13] }));
  await expect(plan(page, pay, true, false, [], vi.fn())).rejects.toThrow(/unknown browser action/);
  expect(network).toHaveBeenCalledOnce();
});

it("preserves provider-specific behavior for gateways and custom models", () => {
  vi.stubEnv("LLM_BASE_URL", "https://gateway.example.org/v1");
  expect(modelOptions(500)).toEqual({ model: expect.anything(), maxOutputTokens: 500 });
  vi.stubEnv("LLM_BASE_URL", undefined);
  config.llm.model = "other";
  expect(modelOptions(400)).toEqual({ model: expect.anything(), maxOutputTokens: 400 });
  config.llm.provider = "anthropic";
  expect(modelOptions()).toEqual({ model: expect.anything() });
  expect(network).not.toHaveBeenCalled();
});
