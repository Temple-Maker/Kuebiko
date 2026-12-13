import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { recordPhotonInbound } from "@/lib/adapters/photon";
import { handleInboundText } from "@/lib/inbound";
import { controlWeb, noMoney, secret } from "@/lib/autonomy/jobs";
import { handleWebTurn } from "@/lib/autonomy/interruptions";
import { current, get, root, save, type Context } from "@/lib/autonomy/state";
import { config } from "@/lib/config";
import { update } from "@/lib/store";

const spawn = vi.hoisted(() =>
  vi.fn(() => {
    throw new Error("Browser launch is disabled in this test");
  }),
);
vi.mock("node:child_process", () => ({ spawn, execFile: spawn }));

const field = "78a0bf86-fcea-44f0-848a-7d33d821a279";
const prompt = "What name should I enter?";
const name = "Robin Lee";
const minute = 60_000;

beforeEach(() => {
  const { dataDir, photon, notte } = config;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-interrupt-"));
  const network = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
  spawn.mockClear();
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("DATA_DIR", temp);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("PHOTON_MOCK", "0");
  vi.stubEnv("PHOTON_SENDER_ID", "pilot-line");
  vi.stubEnv("KUEBIKO_WEB_TASKS", "1");
  vi.stubEnv("NOTTE_PAUSED", "0");
  config.notte = { ...notte, apiKey: randomUUID() };
  config.dataDir = temp;
  config.photon = {
    apiKey: randomUUID(),
    webhookSecret: randomUUID(),
    mock: false,
    projectId: "pilot-project",
    spaceId: "pilot-space",
  };
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, photon, notte });
    fs.rmSync(temp, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  };
});

// The chat webhook sends the first site proposal. The host sends field
// questions, and a later resume returns the saved question as a chat reply.
function accepted(text: string) {
  update((db) =>
    db.messages.push({
      id: randomUUID(),
      providerId: randomUUID(),
      channel: "photon",
      direction: "out",
      mocked: false,
      at: new Date().toISOString(),
      text,
    }),
  );
}

function waiting(by: string, question = field) {
  const meta = { id: "web_012345abcdef", by, started: Date.now() - 15_000 };
  const dir = path.join(root(), meta.id);
  save(dir, "request.json", {
    ...meta,
    goal: "Fill out the appointment form",
    intent: "fill",
    url: "https://clinic.example.org/form",
  });
  save(dir, "status.json", {
    status: "needs_input",
    detail:
      question === "site"
        ? "I found clinic.example.org. Is this the right site? https://clinic.example.org/form"
        : prompt,
    host: "clinic.example.org",
    events: 1,
    at: Date.now() - 1000,
    question,
  });
  save(root(), "current.json", meta);
  if (by === "photon")
    accepted(
      question === "site"
        ? "I found https://clinic.example.org/form\nIs that the right place? I haven’t shared anything with the site."
        : prompt,
    );
  expect(current()?.status.question).toBe(question);
  return dir;
}

// Populate the same message and origin ledger as a verified Photon webhook.
function inbound(text: string, at = Date.now()): Context {
  const photonId = randomUUID();
  const sentAt = new Date(at).toISOString();
  expect(
    recordPhotonInbound({
      type: "message.received",
      data: {
        projectId: config.photon.projectId,
        object: {
          id: photonId,
          createdAt: sentAt,
          platform: "imessage",
          space: { id: "pilot-space", kind: "direct" },
          receivedBy: { id: "pilot-line" },
          sentBy: { kind: "human", id: "pilot-person" },
          content: { type: "text", text },
        },
      },
    }),
  ).toBe(text);
  return { by: "photon", photonId, sentAt };
}

function turn(by: string, text: string) {
  const response = controlWeb(text, by === "photon" ? inbound(text) : { by });
  if (by === "photon" && response) accepted(response);
  return response;
}

function noAnswer(dir: string) {
  expect(fs.readdirSync(dir).filter((f) => f.startsWith("answer-"))).toEqual(
    [],
  );
}

it.each([
  ["photon", "I changed my mind, don't submit it"],
  ["web", "Stop, that is the wrong clinic"],
  ["photon", "Please stop the web task."],
  ["web", "Never mind, don't fill it out."],
])("stops a pending %s task for %s without filling the field", (by, text) => {
  const dir = waiting(by);
  expect(turn(by, text)).toBeTruthy();
  expect(fs.existsSync(path.join(dir, "stop"))).toBe(true);
  noAnswer(dir);
});

it.each(["web", "photon"])(
  "preserves a %s question through unrelated turns and resumes it",
  (by) => {
    const dir = waiting(by);
    for (const text of [
      "Did Sam reply to my email",
      "What's the weather?",
      "Show my tasks",
      "Remind me in 10 minutes to stretch",
    ]) {
      expect(turn(by, text)).toBeUndefined();
      expect(fs.existsSync(path.join(dir, "stop"))).toBe(false);
      noAnswer(dir);
      expect(current()?.status.question).toBe(field);
    }
    expect(turn(by, "web task status")).toContain(prompt);
    noAnswer(dir);
    expect(turn(by, name)).toBeTruthy();
    expect(get(dir, "answer-" + field)).toBe(name);
  },
);

it("holds the question across turns, then repeats it before taking the answer", () => {
  const dir = waiting("photon");
  expect(turn("photon", "Hold on a second")).toMatch(/hold/i);
  expect(turn("photon", "Who emailed me?")).toBeUndefined();
  expect(turn("photon", name)).toMatch(/hold/i);
  noAnswer(dir);
  expect(turn("photon", "Resume the web task")).toBe(prompt);
  noAnswer(dir);
  turn("photon", "Use the name " + name);
  expect(get(dir, "answer-" + field)).toBe(name);
});

it.each([
  ["What favorite color should I enter?", "Use teal", "teal"],
  ["What favourite colour?", "teal", "teal"],
  ["Which shade?", "Deep ocean blue", "Deep ocean blue"],
  ["What size would you like?", "Please use extra large.", "extra large"],
  [
    "Which email address should I use?",
    "My email is robin@contacts.example",
    "robin@contacts.example",
  ],
  ["Which time?", "Friday at 3 pm", "Friday at 3 pm"],
  ["What city should I enter?", "New York", "New York"],
  ["How many people?", "2", "2"],
  ["Which size, “Small” or “Large”?", "Large", "Large"],
  [
    "Any comments?",
    "answer: Could you call after lunch?",
    "Could you call after lunch?",
  ],
])(
  "uses a clear reply to the pending question %s",
  (detail, text, expected) => {
    const dir = waiting("web");
    save(dir, "status.json", { ...current()!.status, detail });
    expect(turn("web", "Why do trees have leaves?")).toBeUndefined();
    turn("web", text);
    expect(get(dir, "answer-" + field)).toBe(expected);
  },
);

it.each([
  "Did Sam reply to my email",
  "Maybe later",
  "Can we talk about something else",
  "Use the browser to look up restaurants",
  "Use teal and submit",
  "Use teal or purple",
  "Use my saved address",
  "Use the web",
  "Use teal?",
  "Use Robin Lee?",
  "answer: https://lookalike.example",
  "answer: my password is private",
  "answer: wire money",
  "answer: more\ntext",
  "yes",
  "approve",
  "status",
])(
  "does not turn an interruption or unsafe value into a field reply (%s)",
  (text) => {
    const dir = waiting("web");
    turn("web", text);
    noAnswer(dir);
  },
);

it("ignores replies from just before this question or superseded by another turn", () => {
  const dir = waiting("photon");
  const early = inbound(name, current()!.status.at - 1);
  controlWeb(name, early);
  noAnswer(dir);
  const first = inbound(name);
  inbound("Did Sam reply?");
  controlWeb(name, first);
  noAnswer(dir);
});

it("lets the emergency stop cross channels and reports a prior claim as uncertain", () => {
  const dir = waiting("photon");
  save(dir, "claimed", true);
  expect(turn("web", "stop web task")).toMatch(/may already/i);
  expect(get(dir, "stop")).toBe(true);
  noAnswer(dir);
});

it("requires the site question again after a side conversation and consumes its answer once", () => {
  const dir = waiting("photon", "site");
  const start = vi.fn(() => "started");
  const reply = (text: string) => {
    const response = handleWebTurn(text, inbound(text), {
      start,
      noMoney,
      secret,
      timeout: 12 * minute,
    });
    if (response) accepted(response);
    return response;
  };
  expect(reply("Did Sam reply to my email")).toBeUndefined();
  expect(reply("yes")).toMatch(/hold/i);
  expect(start).not.toHaveBeenCalled();
  expect(reply("Back to the form")).toContain("clinic.example.org");
  expect(reply("yes")).toBe("started");
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({ url: "https://clinic.example.org/form" }),
  );
  reply("yes");
  expect(start).toHaveBeenCalledTimes(1);
  noAnswer(dir);
});

it.each(["changed destination", "newer task result", "paused", "disabled"])(
  "prevents stale site consent after %s",
  (change) => {
    const dir = waiting("photon", "site");
    if (change === "changed destination")
      save(dir, "request.json", {
        ...current()!.meta,
        url: "https://clinic.example.org/different",
        intent: "fill",
        goal: "Fill out the form",
      });
    if (change === "newer task result")
      update((db) =>
        db.messages.push({
          id: randomUUID(),
          channel: "photon",
          direction: "out",
          text: "Should I show your reminders?",
          at: new Date().toISOString(),
        }),
      );
    if (change === "paused") vi.stubEnv("NOTTE_PAUSED", "1");
    if (change === "disabled") vi.stubEnv("KUEBIKO_WEB_TASKS", "0");
    const start = vi.fn(() => "started");
    handleWebTurn("yes", inbound("yes"), {
      start,
      noMoney,
      secret,
      timeout: 12 * minute,
    });
    expect(start).not.toHaveBeenCalled();
    noAnswer(dir);
  },
);

it.each([
  ["photon", name],
  ["web", "answer: Robin Lee"],
])("stores the exact %s answer once for %s", (by, text) => {
  const dir = waiting(by);
  turn(by, text);
  const target = "answer-" + field;
  expect(get(dir, target)).toBe(name);
  expect(fs.statSync(path.join(dir, target)).mode & 0o777).toBe(0o600);
  turn(by, "answer: Another Name");
  expect(get(dir, target)).toBe(name);
  expect(fs.existsSync(path.join(dir, "stop"))).toBe(false);
});

it.each(["claimed", "stop", "expired", "question deadline", "host deadline"])(
  "rejects answers after %s",
  (state) => {
    const dir = waiting("photon");
    if (state === "expired") vi.setSystemTime(Date.now() + 13 * minute);
    else if (state === "question deadline")
      vi.setSystemTime(current()!.status.at + 4 * minute);
    else if (state === "host deadline")
      save(root(), "current.json", {
        ...current()!.meta,
        started: Date.now() - 8 * minute,
      });
    else save(dir, state, true);
    turn("photon", "answer: Robin Lee");
    noAnswer(dir);
  },
);

it("never reopens a question if the worker has consumed its answer", () => {
  const dir = waiting("web");
  turn("web", name);
  fs.unlinkSync(path.join(dir, "answer-" + field));
  turn("web", "answer: Different name");
  noAnswer(dir);
});

it("answers a side question through the agent and returns to exactly the pending field", async () => {
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("OPENAI_API_KEY", randomUUID());
  const dir = waiting("photon");
  const planner = vi.fn(async () =>
    Response.json({
      status: "completed",
      usage: { input_tokens: 10, output_tokens: 6 },
      output: [
        {
          type: "message",
          content: [
            { type: "output_text", text: "The opposite of north is south." },
          ],
        },
      ],
    }),
  );
  vi.stubGlobal("fetch", planner);
  const chat = async (text: string) => {
    const response = await handleInboundText(text, "photon", inbound(text));
    accepted(response);
    return response;
  };
  expect(await chat("What's the opposite of north?")).toMatch(/south/);
  expect(current()?.status.question).toBe(field);
  noAnswer(dir);
  expect(await chat("Where were we?")).toContain(prompt);
  await chat(name);
  expect(get(dir, "answer-" + field)).toBe(name);
  expect(planner).toHaveBeenCalledTimes(1);
});

it.each(["web", "photon"])(
  "rejects a cross-channel answer on a %s job",
  (by) => {
    const dir = waiting(by);
    turn(by === "web" ? "photon" : "web", name);
    noAnswer(dir);
  },
);

it.each([
  "missing id",
  "different id",
  "different text",
  "missing origin",
  "changed phone",
  "different timestamp",
  "predates question",
  "stale",
])("rejects a Photon answer with %s", (change) => {
  const dir = waiting("photon");
  const ctx = inbound(
    change === "different text" ? "Other Name" : name,
    Date.now() - (change === "predates question" ? 10_000 : 0),
  );
  if (change === "missing id") delete ctx.photonId;
  if (change === "different id") ctx.photonId = randomUUID();
  if (change === "different timestamp")
    ctx.sentAt = new Date(Date.now() - 500).toISOString();
  if (change === "stale") vi.setSystemTime(Date.now() + 6 * minute);
  update((db) => {
    if (change === "missing origin") delete db.messages.at(-1)!.photonOrigin;
    if (change === "changed phone")
      db.photonSpace!.personId = "different-person";
  });
  controlWeb(name, ctx);
  noAnswer(dir);
  expect(fs.existsSync(path.join(dir, "stop"))).toBe(false);
});

it.each(["ambiguous", "expired", "forged", "wrong channel", "stopped"])(
  "does not start a browser for a site confirmation that is %s",
  (change) => {
    const dir = waiting("photon", "site");
    if (change === "expired") vi.setSystemTime(Date.now() + 6 * minute);
    if (change === "stopped") save(dir, "stop", true);
    const text = change === "ambiguous" ? "Yes, but wait" : "yes";
    const ctx: Context =
      change === "wrong channel" ? { by: "web" } : inbound(text);
    if (change === "forged") ctx.photonId = randomUUID();
    controlWeb(text, ctx);
    expect(current()?.status.status).not.toBe("running");
    noAnswer(dir);
  },
);
