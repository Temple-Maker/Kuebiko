import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { handleWebTurn } from "@/lib/autonomy/interruptions";
import { current, get, root, save, type Context } from "@/lib/autonomy/state";
import { config } from "@/lib/config";
import { update, type Message } from "@/lib/store";

const pin = { spaceId: "space", senderId: "line", personId: "person" };
const projectId = "project";
const moment = Date.parse("2026-12-13T20:00:00Z");
const at = (offset = 0) => new Date(moment + offset).toISOString();
const field = "791dd89b-3a34-4a4a-b88d-d8ebee8d984d";
const city = "Which city should I enter?";
const host = "office.example.org";
const url = "https://" + host + "/visit";
// requestWeb's original chat response differs from the saved status used
// for a review. Neither path opens a browser in these tests.
const offered =
  "I found " +
  url +
  "\nIs that the right place? I haven’t shared anything with the site.";
const review = "I found " + host + ". Is this the right site? " + url;
const controls = {
  start: vi.fn(() => "started"),
  secret: /password/i,
  noMoney: /buy/i,
  timeout: 480000,
};

beforeEach(() => {
  const saved = {
    dataDir: config.dataDir,
    photon: config.photon,
    notte: config.notte,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-questions-test-"));
  config.dataDir = dir;
  config.photon = {
    apiKey: "fixture",
    projectId,
    spaceId: pin.spaceId,
    webhookSecret: "fixture",
    mock: false,
  };
  config.notte = { ...saved.notte, apiKey: "fixture" };
  vi.stubEnv("KUEBIKO_WEB_TASKS", "1");
  vi.stubEnv("NOTTE_PAUSED", "0");
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(moment);
  controls.start.mockClear();
  update((db) => {
    db.photonSpace = { ...pin };
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, saved);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

function outbound(text: string, extra: Partial<Message> = {}) {
  const row: Message = {
    id: randomUUID(),
    providerId: randomUUID(),
    mocked: false,
    channel: "photon",
    direction: "out",
    text,
    at: at(),
    ...extra,
  };
  update((db) => db.messages.push(row));
  return row.providerId;
}
function waiting(
  question = field,
  detail = question === "site" ? review : city,
) {
  const meta = {
    id: "web_12345678abcd",
    by: "photon",
    started: moment - 15000,
  };
  const dir = path.join(root(), meta.id);
  save(dir, "request.json", {
    ...meta,
    host,
    url,
    intent: "fill",
    goal: "Fill a form",
  });
  save(dir, "status.json", {
    status: "needs_input",
    question,
    detail,
    at: moment - 2000,
    events: 1,
    host,
  });
  save(root(), "current.json", meta);
  const parent = outbound(question === "site" ? offered : detail, {
    at: at(-1000),
  });
  return { dir, parent };
}
function incoming(text: string, parentMessageId?: string): Context {
  const photonId = randomUUID(),
    sentAt = new Date().toISOString();
  update((db) =>
    db.messages.push({
      id: photonId,
      text,
      at: sentAt,
      channel: "photon",
      direction: "in",
      photonOrigin: { projectId, ...pin, sentAt },
    }),
  );
  return { by: "photon", photonId, sentAt, parentMessageId };
}
const turn = (text: string, parent?: string) =>
  handleWebTurn(text, incoming(text, parent), controls);
const unchanged = (dir: string) => {
  expect(controls.start).not.toHaveBeenCalled();
  expect(current()?.status.status).toBe("needs_input");
  for (const file of [
    "site-choice",
    "stop",
    "answer-" + field,
    "answered-" + field,
  ])
    expect(fs.existsSync(path.join(dir, file))).toBe(false);
};

it.each([
  ["oakland", "oakland"],
  ["san jose", "san jose"],
  ["I live in St. Louis.", "St. Louis"],
  ["My city is São Paulo", "São Paulo"],
  ["Please use O’Fallon", "O’Fallon"],
  ["I’m in new york", "new york"],
  ["San Francisco, please.", "San Francisco"],
])(
  "accepts a city only as an answer to the current field: %s",
  (text, value) => {
    const { dir, parent } = waiting();
    const answer = turn(text, parent);
    expect(answer).toContain("continue");
    expect(answer).not.toContain(value);
    expect(get(dir, "answer-" + field)).toBe(value);
    expect(controls.start).not.toHaveBeenCalled();
  },
);

it.each([
  "maybe oakland",
  "oakland or davis",
  "use my saved address",
  "oakland and submit",
  "oakland\nplease",
  "oakland.test",
  "probably later",
  "same as before",
  "hold on",
  "where is Oakland?",
  "sounds good",
  "password synthetic",
])("never treats %s as a city", (text) => {
  const { dir } = waiting();
  const result = turn(text);
  expect(result || "").not.toContain(text);
  unchanged(dir);
});

it("asks for the missing field naturally and accepts a correction without echoing the input", () => {
  const { dir } = waiting();
  const response = turn("maybe oakland or davis")!;
  expect(response).toContain(city);
  expect(response).not.toMatch(/oakland|davis|answer:|status|reply/i);
  unchanged(dir);
  const corrected = outbound(response);
  turn("davis", corrected);
  expect(get(dir, "answer-" + field)).toBe("davis");
});

it("does not infer a city from a simple answer to a different question", () => {
  const { dir } = waiting(field, "What name should I enter?");
  expect(turn("oakland")).toContain("What should I enter?");
  unchanged(dir);
});

it.each([
  "yes, please!",
  "okay",
  "sure",
  "Yep.",
  "That's the one",
  "Yes, go ahead",
  "please do",
  "sounds good",
])("accepts %s once on the exact initial site proposal", (text) => {
  const { parent } = waiting("site");
  const ctx = incoming(text, parent);
  expect(handleWebTurn(text, ctx, controls)).toBe("started");
  handleWebTurn(text, ctx, controls);
  expect(controls.start).toHaveBeenCalledTimes(1);
  expect(controls.start).toHaveBeenCalledWith(
    expect.objectContaining({ url, by: "photon" }),
  );
});
it.each([
  "no",
  "No thanks",
  "No, thank you.",
  "nope",
  "Not that one",
  "That’s not it",
])("declines %s only on the current site question", (text) => {
  const { dir } = waiting("site");
  expect(turn(text)).toContain("Stopped");
  expect(get(dir, "stop")).toBe(true);
  expect(controls.start).not.toHaveBeenCalled();
});

it.each([
  "Yes, but wait",
  "sure?",
  "yes\nplease",
  "no, actually yes",
  "yes if it's free",
  "ok, change the address",
  "👍",
])("cannot apply %s as a plain site decision", (text) => {
  const { dir } = waiting("site");
  turn(text);
  unchanged(dir);
});

it.each([
  "continue",
  "I'm ready",
  "Ready to continue",
  "I’m ready now",
  "Continue, please.",
])(
  "%s only redisplays a held proposal and requires a new accepted parent",
  (text) => {
    const { dir } = waiting("site");
    expect(turn("wait")).toMatch(/hold/i);
    expect(turn("okay")).toMatch(/hold/i);
    expect(turn("no thanks")).toMatch(/hold/i);
    expect(turn(text)).toBe(review);
    unchanged(dir);
    const latest = outbound(review);
    expect(turn("Yes, please", latest)).toBe("started");
    expect(controls.start).toHaveBeenCalledTimes(1);
  },
);

it("never extends the held site's original deadline", () => {
  const { dir } = waiting("site");
  turn("wait");
  vi.setSystemTime(moment + 284000);
  expect(turn("continue")).toBe(review);
  const parent = outbound(review, { at: new Date().toISOString() });
  vi.setSystemTime(moment + 285000);
  expect(turn("okay", parent)).toMatch(/expired/i);
  unchanged(dir);
});

it.each(["yes, please", "no thanks", "no", "oakland"])(
  "ignores %s on an older identical question",
  (text) => {
    const { dir, parent } = waiting(text === "oakland" ? field : "site");
    outbound(text === "oakland" ? city : offered);
    turn(text, parent);
    unchanged(dir);
  },
);

it.each(["no", "no thanks", "oakland"])(
  "keeps a pending city field open when %s follows an unrelated question",
  (text) => {
    const { dir } = waiting();
    outbound("Would you like to see your reminders?");
    turn(text);
    unchanged(dir);
  },
);

it("keeps a held field paused until a fresh redisplay reaches the phone", () => {
  const { dir } = waiting();
  expect(turn("Hold on")).toMatch(/hold/i);
  expect(turn("no")).toMatch(/hold/i);
  expect(turn("I'm ready")).toBe(city);
  turn("oakland");
  unchanged(dir);
  expect(turn("continue")).toBe(city);
  const parent = outbound(city);
  turn("oakland", parent);
  expect(get(dir, "answer-" + field)).toBe("oakland");
});

it("passes an unrelated question through after an expired site prompt", () => {
  const { dir } = waiting("site");
  vi.setSystemTime(moment + 300000);
  expect(turn("Who emailed me?")).toBeUndefined();
  unchanged(dir);
});

it.each([
  "missing",
  "no provider",
  "newer prompt",
  "newer answer",
  "duplicate",
  "failed",
  "mock",
  "edited",
  "private",
  "before question",
  "future",
  "wrong line",
  "superseded",
  "unsigned",
  "expired",
])("blocks both site decisions with a %s record", (issue) => {
  for (const text of ["okay", "no thanks"]) {
    update((db) => {
      db.messages = [];
      db.photonSpace = { ...pin };
    });
    vi.setSystemTime(moment);
    const { dir } = waiting("site");
    if (issue === "expired") vi.setSystemTime(moment + 300000);
    if (issue === "newer prompt") outbound("Did you want a reminder?");
    if (issue === "newer answer") incoming("A different request");
    const ctx = incoming(text);
    if (issue === "superseded") incoming("Wait");
    update((db) => {
      const row = db.messages[0];
      if (issue === "missing") db.messages.shift();
      if (issue === "no provider") delete row.providerId;
      if (issue === "duplicate")
        db.messages.unshift({ ...row, id: randomUUID() });
      if (issue === "failed") row.failed = true;
      if (issue === "mock") row.mocked = true;
      if (issue === "edited") row.text += " Something else";
      if (issue === "private") row.privateKind = "media";
      if (issue === "before question") row.at = at(-2100);
      if (issue === "future") row.at = at(1);
      if (issue === "wrong line") db.photonSpace!.senderId = "elsewhere";
      if (issue === "unsigned") delete db.messages.at(-1)!.photonOrigin;
    });
    handleWebTurn(text, ctx, controls);
    unchanged(dir);
  }
});
