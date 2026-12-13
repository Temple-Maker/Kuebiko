import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { config } from "../lib/config";
import { update } from "../lib/store";
import {
  dispatchDueNudges as dispatch,
  handleNudgeText as chat,
} from "../lib/personal/proactive";
import { dispatchDueReminders, handleTaskText } from "../lib/personal/tasks";

const mocks = vi.hoisted(() => ({ candidates: vi.fn(), settings: vi.fn() }));
vi.mock("../lib/personal/followups", () => ({
  proactiveCandidates: mocks.candidates,
}));
vi.mock("../lib/personal/profile", () => ({
  proactiveSettings: mocks.settings,
}));

const noon = Date.parse("2026-12-13T12:00:00-08:00");
const hour = 3_600_000;
const paired = { spaceId: "family", senderId: "florence", personId: "parent" };
const defaults = { enabled: true, quietStart: 0, quietEnd: 0, snoozeUntil: 0 };
const send = vi.fn<(body: string, id: string) => Promise<boolean>>();
const item = (key: string, due = noon, expires = noon + 48 * hour) => ({
  key,
  due,
  expires,
  body: "Follow up on " + key,
});

function inbound(text: string, time = noon, personId = paired.personId) {
  const sentAt = new Date(time).toISOString();
  const photonId = randomUUID();
  const { projectId } = config.photon;
  update((db) => {
    db.messages.push({
      id: photonId,
      channel: "photon",
      direction: "in",
      at: new Date().toISOString(),
      photonOrigin: { ...paired, personId, projectId, sentAt },
      text,
    });
  });
  return { by: "photon", sentAt, photonId };
}

beforeEach(() => {
  const original = { dataDir: config.dataDir, photon: config.photon };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-proactive-"));
  config.dataDir = dir;
  config.photon = {
    mock: false,
    apiKey: "synthetic-key",
    webhookSecret: "synthetic-secret",
    projectId: "test-project",
    spaceId: paired.spaceId,
  };
  vi.stubEnv("PHOTON_SENDER_ID", paired.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  const network = vi.fn<typeof fetch>().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(noon);
  send.mockReset().mockResolvedValue(true);
  mocks.candidates.mockReset().mockReturnValue([item("visit")]);
  mocks.settings.mockReset().mockReturnValue({ ...defaults });
  update((db) => {
    db.photonSpace = paired;
  });
  inbound("status");
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, original);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

it("only sends during the due window, excluding the expiry instant", async () => {
  mocks.candidates.mockReturnValue([
    item("expired", noon - hour, noon),
    item("upcoming", noon + hour),
  ]);
  expect(await dispatch(send)).toBe(0);
  expect(send).not.toHaveBeenCalled();
  expect(await dispatch(send, noon + hour)).toBe(1);
  expect(send.mock.calls[0][0]).toContain("upcoming");
});

it("requires a nonmock project and a matching paired conversation", async () => {
  const valid = config.photon;
  for (const change of [
    { mock: true },
    { projectId: "" },
    { spaceId: "other" },
  ]) {
    config.photon = { ...valid, ...change };
    await dispatch(send);
  }
  config.photon = valid;
  vi.stubEnv("PHOTON_SENDER_ID", "different-line");
  await dispatch(send);
  vi.stubEnv("PHOTON_SENDER_ID", paired.senderId);
  update((db) => {
    delete db.photonSpace;
  });
  await dispatch(send);
  expect(send).not.toHaveBeenCalled();
});

it("defers while disabled or snoozed without consuming the candidate", async () => {
  mocks.settings.mockReturnValue({ ...defaults, enabled: false });
  expect(await dispatch(send)).toBe(0);
  mocks.settings.mockReturnValue({ ...defaults, snoozeUntil: noon + hour });
  expect(await dispatch(send, noon + hour - 1)).toBe(0);
  expect(await dispatch(send, noon + hour)).toBe(1);
});

it("rechecks opt-out and obsolete suggestions while holding the claim lock", async () => {
  mocks.settings.mockReturnValueOnce(defaults).mockReturnValueOnce({
    ...defaults,
    enabled: false,
  });
  expect(await dispatch(send)).toBe(0);
  mocks.candidates.mockReturnValueOnce([item("visit")]).mockReturnValueOnce([]);
  expect(await dispatch(send)).toBe(0);
  expect(send).not.toHaveBeenCalled();
  expect(await dispatch(send)).toBe(1);
});

it("does not transfer suggestions to a replacement pairing", async () => {
  expect(await dispatch(send)).toBe(1);
  mocks.candidates.mockReturnValue([item("other")]);
  update((db) => {
    db.photonSpace = { ...paired, personId: "different" };
  });
  expect(await dispatch(send, noon + 3 * hour)).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
});

it("counts ambiguous attempts across midnight and against the daily cap", async () => {
  const night = noon + 11 * hour;
  mocks.candidates.mockReturnValue(
    ["a", "b", "c", "d"].map((key) => item(key)),
  );
  send.mockResolvedValue(false);
  await dispatch(send, night);
  await dispatch(send, night + hour);
  expect(send).toHaveBeenCalledTimes(1);
  await dispatch(send, night + 2 * hour);
  await dispatch(send, night + 4 * hour);
  await dispatch(send, night + 6 * hour);
  expect(send).toHaveBeenCalledTimes(3);
});

it.each([
  [22, 8, 10, 20],
  [13, 15, 1, 3],
])(
  "respects Pacific quiet hours from %i to %i",
  async (quietStart, quietEnd, from, to) => {
    mocks.settings.mockReturnValue({ ...defaults, quietStart, quietEnd });
    expect(await dispatch(send, noon + from * hour)).toBe(0);
    expect(await dispatch(send, noon + to * hour - 1)).toBe(0);
    expect(await dispatch(send, noon + to * hour)).toBe(1);
  },
);

it("sends one per poll, spaced two hours apart, at most twice per Pacific day", async () => {
  mocks.candidates.mockReturnValue([item("one"), item("two"), item("three")]);
  expect(await dispatch(send)).toBe(1);
  expect(await dispatch(send, noon + 2 * hour - 1)).toBe(0);
  expect(await dispatch(send, noon + 2 * hour)).toBe(1);
  // UTC has rolled over, but it is still the same afternoon in California.
  expect(await dispatch(send, noon + 4 * hour)).toBe(0);
  expect(await dispatch(send, noon + 12 * hour - 1)).toBe(0);
  expect(await dispatch(send, noon + 12 * hour)).toBe(1);
  expect(new Set(send.mock.calls.map(([body]) => body)).size).toBe(3);
  expect(new Set(send.mock.calls.map(([, id]) => id)).size).toBe(3);
});

it("persists the claim before awaiting delivery, including across overlapping polls", async () => {
  let finish!: (ok: boolean) => void;
  send.mockReturnValueOnce(
    new Promise<boolean>((resolve) => {
      finish = resolve;
    }),
  );
  const first = dispatch(send);
  const competing = dispatch(send, noon + 3 * hour);
  finish(true);
  expect(await Promise.all([first, competing])).toEqual([1, 0]);
  expect(await dispatch(send, noon + 24 * hour)).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
});

it.each(["false", "throw", "nonboolean"])(
  "never retries uncertain delivery (%s)",
  async (result) => {
    if (result === "throw") send.mockRejectedValueOnce(Error("offline"));
    else if (result === "false") send.mockResolvedValueOnce(false);
    else send.mockResolvedValueOnce("accepted" as unknown as boolean);
    expect(await dispatch(send)).toBe(0);
    expect(await dispatch(send, noon + 24 * hour)).toBe(0);
    expect(send).toHaveBeenCalledTimes(1);
  },
);

it.each([
  ["web", "dismiss follow-up"],
  ["photon", "dismiss reminder"],
  ["web", "Please clear that follow up"],
  ["photon", "I’m all set with that follow-up"],
])(
  "dismisses one pending nudge from %s with “%s” and keeps explicit reminders",
  async (by, text) => {
    mocks.candidates.mockReturnValue([
      item("visit"),
      item("later", noon + hour),
    ]);
    const explicit = "Remind me in 10 minutes to call home";
    await handleTaskText(explicit, inbound(explicit));
    expect(chat(text, by === "web" ? { by } : inbound(text))).toBeDefined();
    expect(await dispatch(send)).toBe(0);
    expect(send).not.toHaveBeenCalled();
    expect(await dispatchDueReminders(send, noon + hour)).toBe(1);
    expect(send.mock.calls[0][0]).toContain("call home");
    expect(await dispatch(send, noon + hour)).toBe(1);
    expect(send.mock.calls[1][0]).toContain("later");
  },
);

it.each([
  "Could you dismiss that last follow-up?",
  "I’m all set with that follow-up",
  "I don’t need that last nudge anymore",
  "You can dismiss the last check-in",
  "Please clear that follow up",
  "I’m done with that follow-up, thanks",
  "I'm all set with this follow‑up.",
  "Can you please dismiss the latest nudge?",
])("dismisses only the most recent notification for “%s”", async (text) => {
  mocks.candidates.mockReturnValue([item("first"), item("second")]);
  expect(await dispatch(send)).toBe(1);
  vi.setSystemTime(noon + 2 * hour);
  expect(await dispatch(send)).toBe(1);
  const ctx = inbound(text, Date.now());
  expect(chat(text, ctx)).toContain("dismissed that follow-up");
  expect(chat(text, ctx)).toContain("already handled");
  expect(chat(text, inbound(text, Date.now()))).toContain("already dismissed");
});

it("leaves advice, mixed requests and other kinds of cancellation alone", async () => {
  for (const text of [
    "Please don't dismiss that follow-up",
    "I'm not done with that follow-up",
    "I don’t need you to dismiss that last nudge anymore",
    "Should I dismiss the last check-in?",
    "I'm done with that follow-up?",
    "If it's overdue, clear that follow up",
    "Dismiss this follow-up unless I reply",
    "Clear that nudge and cancel my appointment",
    "Dismiss that follow-up\nresume follow-ups",
    "Pause follow-ups",
    "Resume follow-ups",
    "Dismiss my second follow-up",
    "Dismiss that follow-up about my appointment",
    "Clear that appointment",
    "Cancel it",
    "Dismiss that",
    "I’m all set",
    "I'm done with that reminder",
    "Could you dismiss that last reminder?",
    "Dismiss reminder #2",
    "Clear all follow-ups",
    "Draft an email saying please clear that follow up",
  ]) {
    expect(chat(text, { by: "web" }), text).toBeUndefined();
  }
  expect(await dispatch(send)).toBe(1);
});

it("checks the exact signed request and consumes an ambiguous dismissal once", async () => {
  const text = "Could you dismiss that last follow-up?";
  for (const ctx of [
    inbound("dismiss follow-up"),
    inbound(text, noon, "other"),
    inbound(text, noon - 5 * 60_000),
    inbound(text, noon + 5_001),
    { by: "email" },
  ]) {
    expect(chat(text, ctx)).toContain("No follow-ups were changed");
  }
  mocks.candidates.mockReturnValue([item("first"), item("second")]);
  const ctx = inbound(text);
  expect(chat(text, ctx)).toContain("Nothing changed");
  mocks.candidates.mockReturnValue([item("second")]);
  expect(chat(text, ctx)).toContain("already handled");
  expect(await dispatch(send)).toBe(1);
});

it("dismisses a received follow-up without clearing the delivery limit", async () => {
  mocks.candidates.mockReturnValue([item("visit"), item("next")]);
  expect(await dispatch(send)).toBe(1);
  const text = "dismiss follow-up";
  expect(chat(text, inbound(text))).toMatch(/dismissed that follow-up/);
  expect(await dispatch(send, noon + hour)).toBe(0);
  expect(await dispatch(send, noon + 2 * hour)).toBe(1);
  expect(send.mock.calls[1][0]).toContain("next");
});

it("keeps a late dismissal tied to an expired draft even after a second reply", async () => {
  const appointment = item("appointment", noon + 3 * hour);
  mocks.candidates.mockReturnValue([
    item("draft", noon, noon + 60_000),
    appointment,
  ]);
  expect(await dispatch(send)).toBe(1);
  vi.setSystemTime(noon + 90_000);
  mocks.candidates.mockReturnValue([appointment]);
  const text = "I'm done with that follow-up, thanks";
  expect(chat(text, inbound(text, Date.now()))).toMatch(
    /dismissed that follow-up/,
  );
  expect(chat(text, inbound(text, Date.now()))).toMatch(/already dismissed/);
  expect(await dispatch(send, appointment.due)).toBe(1);
  expect(send.mock.calls[1][0]).toContain("appointment");
});

it.each([
  { name: "future", candidates: [item("meeting", noon + hour)], when: noon },
  { name: "predates the item", candidates: [item("meeting")], when: noon - 1 },
  {
    name: "ambiguous",
    candidates: [item("meeting"), item("draft")],
    when: noon,
  },
])(
  "leaves unmatched pending items alone ($name)",
  async ({ candidates, when }) => {
    mocks.candidates.mockReturnValue(candidates);
    const text = "dismiss reminder";
    expect(chat(text, inbound(text, when))).toContain("Nothing changed");
    expect(await dispatch(send, noon + hour)).toBe(1);
    expect(send.mock.calls[0][0]).toContain("meeting");
  },
);

it("does not redirect a stale dismissal to an earlier or later notification", async () => {
  mocks.candidates.mockReturnValue([item("earlier"), item("latest")]);
  expect(await dispatch(send)).toBe(1);
  vi.setSystemTime(noon + 2 * hour);
  expect(await dispatch(send)).toBe(1);
  const text = "dismiss follow-up";
  expect(chat(text, inbound(text, Date.now() - 1))).toMatch(
    /No follow-ups were changed/,
  );
  expect(chat(text, inbound(text, Date.now()))).toMatch(
    /dismissed that follow-up/,
  );
  expect(chat(text, inbound(text, Date.now()))).toMatch(/already dismissed/);
});

it("ignores unrelated messages and resists stale, forged and external dismissal", async () => {
  for (const text of [
    "yes",
    "no",
    "cancel reminder 1",
    "my reminders",
    "status",
  ]) {
    expect(chat(text, { by: "web" })).toBeUndefined();
  }
  const text = "dismiss reminder";
  chat(text, { by: "email" });
  chat(text, { ...inbound(text), photonId: "missing" });
  chat(text, inbound("another request"));
  chat(text, inbound(text, noon, "someone-else"));
  chat(text, inbound(text, noon - 6 * 60_000));
  expect(await dispatch(send)).toBe(1);
});

it("does not let a replayed dismissal remove a later suggestion", async () => {
  const text = "dismiss follow-up";
  const message = inbound(text);
  chat(text, message);
  mocks.candidates.mockReturnValue([item("visit"), item("new")]);
  chat(text, message);
  expect(await dispatch(send)).toBe(1);
  expect(send.mock.calls[0][0]).toContain("new");
});
