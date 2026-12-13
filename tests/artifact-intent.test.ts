import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { config } from "@/lib/config";
import { documentRequest } from "@/lib/artifacts/compose";
import { now, update } from "@/lib/store";

beforeEach(() => {
  const original = config.dataDir;
  config.dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "document-intent-"));
  vi.stubEnv("KUEBIKO_ARTIFACTS", "1");
  return () => {
    fs.rmSync(config.dataDir, { recursive: true, force: true });
    config.dataDir = original;
    vi.unstubAllEnvs();
  };
});
function request(text: string) {
  update((db) => {
    db.messages.push({
      channel: "console",
      direction: "in",
      id: "input",
      at: now(),
      text,
    });
  });
  return documentRequest(text, { by: "web" });
}
it.each([
  "Can you give me a brief answer?",
  "Please keep it brief.",
  "Can you brief me on the options?",
  "Write a brief email to my teacher.",
  "Can you make this a brief explanation?",
])("leaves %s in the conversation", (text) => {
  expect(request(text)).toBeUndefined();
});
it.each([
  "Can you put together a brief?",
  "Make a brief: Stage setup at noon.",
  "Could you turn this into a one-pager?",
  "Write a short brief for practice.",
])("recognizes %s as a private document", (text) => {
  expect(request(text)?.kind).toBe("onepager");
});
it("preserves an explicit meeting brief", () => {
  expect(request("Prepare a meeting brief for me.")?.kind).toBe("brief");
});
