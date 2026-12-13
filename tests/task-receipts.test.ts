import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { converse } from "@/lib/autonomy/assistant";
import { think } from "@/lib/autonomy/model";
import { config } from "@/lib/config";
import { handleTaskText, handleTaskTool } from "@/lib/personal/tasks";
import { read, update } from "@/lib/store";

vi.mock(import("@/lib/autonomy/model"), async (original) => ({
  ...(await original()),
  think: vi.fn().mockRejectedValue(Error("planner unavailable")),
  metric: vi.fn(),
}));

const pin = { personId: "parent", senderId: "line", spaceId: "family" };
const web = { by: "web" };
const add = "Add task buy stamps";
const close = "Complete task 1";
const natural = "Could you add buy stamps to my task list?";
const rename = fs.renameSync;
const rows = () =>
  JSON.parse(fs.readFileSync(path.join(config.dataDir, "db.json"), "utf8"))
    .personal?.tasks ?? [];

beforeEach(() => {
  const original = { dataDir: config.dataDir, photon: config.photon };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "task-receipts-"));
  config.dataDir = dir;
  config.photon = {
    mock: true,
    projectId: "test",
    spaceId: "",
    apiKey: "",
    webhookSecret: "",
  };
  vi.stubEnv("PHOTON_SENDER_ID", "");
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.clearAllMocks();
  update((db) => {
    db.photonSpace = pin;
  });
  return () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, original);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

function inbound(text: string, age = 0) {
  const photonId = randomUUID();
  const sentAt = new Date(Date.now() - age).toISOString();
  update((db) => {
    db.messages.push({
      id: photonId,
      channel: "photon",
      direction: "in",
      at: sentAt,
      text,
      photonOrigin: { ...pin, projectId: "test", sentAt },
    });
  });
  return { by: "photon", photonId, sentAt };
}

it("handles a single grounded request even without a planner, including replay and completion", async () => {
  const context = inbound(natural);
  expect(await converse(natural, context)).toBe("I added “buy stamps” to your list.");
  expect(await converse(natural, context)).toMatch(/already recorded/);
  const finish = "Mark task #1 as done";
  expect(await converse(finish, inbound(finish))).toBe("I checked “buy stamps” off your list.");
  expect(rows()).toMatchObject([{ text: "buy stamps", done: true }]);
  expect(think).not.toHaveBeenCalled();
});

it("does not save a placeholder, stale instruction or substituted title", async () => {
  expect(await converse("Put that on my to-do list", web)).toMatch(
    /what should I add/i,
  );
  expect(await converse(natural, inbound(natural, 5 * 60_000))).toMatch(/time/);
  expect(await converse(natural, inbound("Something else"))).toMatch(/verify/);
  expect(
    await handleTaskTool(natural, inbound(natural), "Add task buy milk"),
  ).toBeUndefined();
  expect(rows()).toHaveLength(0);
});

it.each([add, close])(
  "checks the actual record if an exception follows the commit of %s",
  async (text) => {
    if (text === close) await handleTaskText(add, web);
    const context = inbound(text);
    const commit = vi
      .spyOn(fs, "renameSync")
      .mockImplementationOnce((src, dest) => {
        rename(src, dest);
        throw Error("private postcommit error");
      });
    expect(await handleTaskText(text, context)).toBe(
      text === add ? "I added “buy stamps” to your list." : "I checked “buy stamps” off your list.",
    );
    expect(commit).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(1);
    expect(!!rows()[0].done).toBe(text === close);
  },
);

it.each(["throw", "drop"])(
  "detects an uncommitted addition on %s without resubmitting or matching an old title",
  async (mode) => {
    await handleTaskText(add, web);
    const context = inbound(natural);
    const commit = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {
      if (mode === "throw") throw Error("private write failure");
    });
    const reply = await converse(natural, context);
    expect(reply).toMatch(/checked.*couldn’t find that new task/);
    expect(reply).not.toMatch(/private|added task/i);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(rows()).toHaveLength(1);
  },
);

it("checks the same task is still open after a failed completion", async () => {
  await handleTaskText(add, web);
  const commit = vi.spyOn(fs, "renameSync").mockImplementationOnce(() => {});
  expect(await handleTaskText(close, web)).toMatch(/task 1 is still open/i);
  expect(commit).toHaveBeenCalledTimes(1);
  expect(rows()[0].done).toBeUndefined();
});

it.each([
  "source",
  "owner",
  "text",
  "createdAt",
  "pairing",
  "original",
  "done",
  "completedBy",
])("rejects a mismatched %s at readback", async (field) => {
  const command = field === "completedBy" ? close : add;
  if (command === close) await handleTaskText(add, web);
  const context = inbound(command);
  const commit = vi
    .spyOn(fs, "renameSync")
    .mockImplementationOnce((src, dest) => {
      const db = JSON.parse(fs.readFileSync(src, "utf8"));
      if (field === "pairing") db.photonSpace.personId = "other";
      else if (field === "original") db.messages[0].text = "different";
      else db.personal.tasks[0][field] = "different";
      fs.writeFileSync(src, JSON.stringify(db));
      rename(src, dest);
    });
  expect(await handleTaskText(command, context)).toMatch(/couldn’t verify/);
  expect(commit).toHaveBeenCalledTimes(1);
});

it.each([1, 2])(
  "rechecks only the read when interrupted %i time(s)",
  async (failures) => {
    const readFile = fs.readFileSync;
    let attempts = 0;
    const commit = vi
      .spyOn(fs, "renameSync")
      .mockImplementationOnce((src, dest) => {
        rename(src, dest);
        vi.spyOn(fs, "readFileSync").mockImplementation((file, options) => {
          if (attempts++ < failures)
            throw Object.assign(Error("interrupted"), { code: "EINTR" });
          return readFile(file, options);
        });
      });
    const reply = await handleTaskText(add, web);
    expect(attempts).toBe(2);
    expect(commit).toHaveBeenCalledTimes(1);
    expect(reply).toMatch(failures === 1 ? /I added “buy stamps”/ : /couldn’t verify/);
  },
);

it("does not assume either success or failure if the readback is unavailable", async () => {
  const commit = vi
    .spyOn(fs, "renameSync")
    .mockImplementationOnce((src, dest) => {
      rename(src, dest);
      vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
        throw Error("private read error");
      });
    });
  const reply = await handleTaskText(add, web);
  expect(reply).toMatch(/couldn’t verify.*check your task list/i);
  expect(reply).not.toMatch(/private|added task|couldn’t save/i);
  expect(commit).toHaveBeenCalledTimes(1);
  expect(read()).toMatchObject({
    personal: { tasks: [{ text: "buy stamps" }] },
  });
});
