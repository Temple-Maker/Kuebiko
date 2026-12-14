import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/chat/route";
import { reportProgress } from "@/lib/autonomy/jobs";
import { get, root, save, webState } from "@/lib/autonomy/state";
import { form } from "@/lib/care/types";
import { config } from "@/lib/config";
import mail from "@/lib/family/mail.json";
import { ingest } from "@/lib/family/record";
import { read } from "@/lib/store";

const { start, spawn } = vi.hoisted(() => ({ start: vi.fn(), spawn: vi.fn() }));
vi.mock("@/lib/runner", () => ({ startRunInBackground: start }));
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), spawn,
}));

beforeEach(() => {
  const dataDir = config.dataDir;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "florence-web-review-"));
  config.dataDir = temp;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse("2026-12-13T21:00:00Z"));
  vi.stubEnv("DATA_DIR", temp);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("FAMILY_OFFLINE", "1");
  vi.stubEnv("OPENAI_API_KEY", "offline");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("KUEBIKO_WEB_TASKS", "1");
  vi.stubEnv("KUEBIKO_WEB_REMINDERS", "0");
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  start.mockReset().mockResolvedValue({});
  spawn.mockReset().mockImplementation(() => { throw Error("No browser in this fixture"); });
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    config.dataDir = dataDir;
    fs.rmSync(temp, { recursive: true, force: true });
    expect(spawn).not.toHaveBeenCalled();
    expect(network).not.toHaveBeenCalled();
  };
});

async function chat(text: string, webReviewId?: string) {
  const response = await POST(new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, webReviewId }),
  }));
  expect(response.status).toBe(200);
  const { reply } = await response.json();
  expect(read().messages.at(-1)).toMatchObject({
    direction: "out", channel: "console", text: reply,
  });
  return reply as string;
}

it("accepts the suggested Bright Steps intake note without approving submission", async () => {
  await ingest(mail.find(m => m.id === "family")!, "me", false);
  expect(await chat("Fill out a form at Bright Steps")).toMatch(/intake.*records/i);
  expect(await chat("intake")).toContain("Speech therapy intake");
  expect(read().careDialog?.stage).toBe("details");
  expect(start).not.toHaveBeenCalled();
  expect(await chat("yes")).toContain("I’ll ask before I submit");
  expect(start).toHaveBeenCalledExactlyOnceWith(
    form, "me", "yes",
    expect.objectContaining({ kind: "intake", detail: "Speech therapy intake" }),
    undefined,
  );
  expect(read().careDialog).toBeUndefined();
  expect(read().approvals).toEqual([]);
  expect(read().runs).toEqual([]);
  expect(webState()).toBeUndefined();
});

async function review(kind: "fill" | "submit" | "book" = "submit") {
  const meta = { id: "web_12345678abcd", by: "web", started: Date.now() - 15_000 };
  const dir = path.join(root(), meta.id);
  const host = "office.example.org";
  const question = randomUUID();
  const action = kind === "book" ? "Confirm booking" : "Submit form";
  const detail = "Ready for review at " + host +
    ". Nothing has been submitted. Reply “" + action + "” to proceed.";
  save(dir, "request.json", {
    ...meta, intent: kind, goal: "Prepare the request", url: "https://" + host + "/visit",
  });
  save(dir, "status.json", {
    status: "needs_input", review: kind, question, detail, host,
    at: Date.now() - 1000, events: 3,
  });
  save(root(), "current.json", meta);
  await reportProgress();
  expect(read().messages.at(-1)).toMatchObject({
    channel: "console", direction: "out", text: detail,
  });
  const state = webState();
  expect(state).toMatchObject({ review: kind, reviewId: question, detail });
  const answer = () => get(dir, "answer-" + question);
  const stopped = () => get(dir, "stop");
  return { action, detail, id: state!.reviewId!, answer, stopped, dir };
}

it.each(["fill", "submit", "book"] as const)(
  "requires the exact action and current ID for the displayed %s review", async kind => {
    const { action, detail, id, answer, stopped, dir } = await review(kind);
    expect(await chat("yes")).toBe(detail);
    expect(await chat("yes", id)).toBe(detail);
    expect(answer()).toBeUndefined();
    expect(stopped()).toBeUndefined();
    expect(await chat(action, id)).toMatch(/continue/i);
    expect(answer()).toBe("approve-" + kind);
    // Simulate the worker consuming the answer, then replay the same button.
    fs.unlinkSync(path.join(dir, "answer-" + id));
    expect(await chat(action, id)).toMatch(/already/i);
    expect(answer()).toBeUndefined();
    expect(start).not.toHaveBeenCalled();
  },
);

it.each(["missing", "stale"])("rejects a %s review ID without creating a different job", async mode => {
  const { action, answer, id, stopped } = await review();
  expect(await chat(action, mode === "missing" ? undefined : randomUUID())).toMatch(/match|current/i);
  expect(answer()).toBeUndefined();
  expect(stopped()).toBeUndefined();
  expect(webState()?.reviewId).toBe(id);
  expect(start).not.toHaveBeenCalled();
});

it.each(["No", "Stop web task"])("stops the displayed review on %s and ignores a later confirmation", async text => {
  const { action, id, answer, stopped } = await review();
  expect(await chat(text)).toMatch(/stop/i);
  expect(stopped()).toBe(true);
  await chat(action, id);
  expect(answer()).toBeUndefined();
  expect(start).not.toHaveBeenCalled();
});
