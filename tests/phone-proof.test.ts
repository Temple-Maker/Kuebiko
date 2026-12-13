import { it, expect, vi } from "vitest";
import { booking, form } from "../lib/care/types";
import { approvalPrompt } from "../lib/trust/approvals";
import { clinic, pay } from "../lib/accounts";
import { careHash } from "../lib/care/workflow";
import {
  currentPhoneTask,
  verifyConversation,
  verifyPhoneTrace,
} from "../lib/adapters/phone-proof";
import type { Run, Approval, DB, Message } from "../lib/store";

const when = (n: number) =>
  new Date(Date.UTC(2026, 11, 13, 20, 0, n)).toISOString();
function sample() {
  const slot = {
    id: "morning",
    start: when(300),
    label: "Mon, Dec 14 at 9:30 AM Pacific",
  };
  const care = {
    kind: "book" as const,
    slot,
    child: "Maya Bell",
    parent: "Alex Bell",
    email: "test@example.test",
    detail: "Speech therapy visit",
  };
  const run: Run = {
    id: "a",
    userId: "me",
    choreId: booking,
    status: "succeeded",
    mode: "notte",
    worker: "smol",
    modelUsed: true,
    startedAt: when(5),
    endedAt: when(15),
    viewerUrl: "https://example.test/view",
    care,
    careReceipt: { kind: "book", ref: "APT-EXAMPLE", at: when(13), slot },
    summary: "Confirmed APT-EXAMPLE.",
    traceId: "b".repeat(32),
    photonRequestIds: ["first", "selected"],
    steps: ["review", "asked", "approved", "verified"].map((tool, i) => ({
      tool,
      input: null,
      output: i === 3 ? "Confirmed APT-EXAMPLE." : "",
      at: when([6, 7, 11, 14][i]),
    })),
  };
  const a: Approval = {
    id: "apr_012345abcdef",
    runId: run.id,
    payee: clinic,
    action: "book",
    amountUsd: 0,
    careHash: careHash(care),
    createdAt: when(6),
    expiresAt: when(35),
    decidedAt: when(11),
    usedAt: when(12),
    status: "approved",
    used: true,
    decidedBy: "photon",
    photonReplyId: "yes",
    reason: "Book appointment",
  };
  const inbound = (id: string, text: string, time: number): Message => ({
    id,
    text,
    at: when(time),
    channel: "photon",
    direction: "in",
  });
  const outbound = (id: string, text: string, time: number): Message => ({
    ...inbound("local-" + id, text, time),
    providerId: id,
    direction: "out",
    mocked: false,
  });
  const messages: Message[] = [
    inbound("first", "Can you book an appointment?", 1),
    { ...outbound("offer", "Pick a slot", 2), replyTo: "first" },
    inbound("selected", "1", 4),
    {
      ...outbound("ask", approvalPrompt(a, run), 7),
      notification: { runId: "a", purpose: "approval" },
    },
    inbound("yes", "Yes", 10),
    {
      ...outbound("result", run.summary!, 16),
      notification: { runId: "a", purpose: "result" },
    },
  ];
  const db: DB = {
    photonSpace: { personId: "tester", senderId: "line", spaceId: "home" },
    messages,
    runs: [run],
    approvals: [a],
    scenarios: {},
    families: {},
    deliveries: [],
    users: [],
    sites: [],
    lessons: [],
  };
  const remote = messages.map((m, i) => ({
    id: m.providerId || m.id,
    platform: "imessage",
    projectId: "test-project",
    createdAt: m.at,
    deletedAt: null,
    content: { type: "text", text: m.text },
    space: { id: "home", kind: "direct" },
    receivedBy: { id: "line" },
    sentBy:
      m.direction === "in"
        ? { kind: "human", id: "tester" }
        : { kind: "agent", id: "line" },
    status: m.direction === "in" ? "received" : "delivered",
    timestamps: { deliveredAt: when([1, 3, 4, 8, 10, 17][i]) },
  }));
  const lookup = vi.fn(async (id: string) => remote.find((m) => m.id === id));
  const check = () => verifyConversation(db, run, "test-project", lookup);
  return { a, run, db, messages, remote, check, lookup };
}

function refreshPrompt(s: ReturnType<typeof sample>) {
  s.messages[3].text = approvalPrompt(s.a, s.run);
  s.remote[3].content.text = s.messages[3].text;
}

function likeSample(source: "webhook" | "poll" = "webhook") {
  const s = sample();
  s.a.allowLike = true;
  refreshPrompt(s);
  const local = s.messages[4];
  local.id = s.a.photonReplyId = "tap";
  local.text = "👍";
  local.privateKind = "reaction";
  local.reactionSource = source;
  local.reactionTo = s.messages[3].providerId;
  local.photonOrigin = {
    personId: "tester",
    senderId: "line",
    spaceId: "home",
    projectId: "test-project",
    sentAt: when(10),
  };
  const tap = Object.assign(s.remote[4], {
    id: local.id,
    parentMessageId: local.reactionTo,
    content: { type: "reaction", kind: "native", reaction: "like" },
    timestamps: { receivedAt: when(10) },
  });
  return { ...s, local, tap };
}

it.each(["webhook", "poll"] as const)(
  "verifies a native like from %s on the delivered zero-dollar review",
  async (source) => {
    const { check, lookup } = likeSample(source);
    expect(await check()).toBe("verified");
    expect(lookup.mock.calls.map(([id]) => id)).toEqual([
      "first",
      "offer",
      "selected",
      "ask",
      "tap",
      "result",
    ]);
  },
);

it("requires the review to have explicitly offered like approval", async () => {
  for (const flag of [undefined, false]) {
    const s = likeSample();
    if (flag === undefined) delete s.a.allowLike;
    else s.a.allowLike = flag;
    refreshPrompt(s);
    expect(await s.check()).not.toBe("verified");
    expect(s.lookup).not.toHaveBeenCalled();
  }
});

it("checks the age when Florence received the like, even on a longer approval window", async () => {
  const s = likeSample("poll");
  s.a.expiresAt = when(340);
  s.a.decidedAt = when(311);
  s.run.steps[2].at = when(311);
  s.a.usedAt = when(312);
  s.run.careReceipt!.at = when(313);
  s.run.steps[3].at = when(314);
  s.run.endedAt = when(315);
  s.messages[5].at = when(316);
  s.remote[5].createdAt = when(316);
  s.remote[5].timestamps.deliveredAt = when(317);
  s.local.at = when(309);
  expect(await s.check()).toBe("verified");
  s.lookup.mockClear();
  s.local.at = when(310);
  expect(await s.check()).not.toBe("verified");
  expect(s.lookup).not.toHaveBeenCalled();
});

it("keeps a matching paid review verifiable only by its original text path", async () => {
  function paid(s: ReturnType<typeof sample>) {
    s.run.choreId = pay;
    delete s.run.care;
    delete s.run.careReceipt;
    delete s.a.careHash;
    s.run.receipt = {
      ref: "PAY-EXAMPLE",
      invoice: "BS-104",
      amount: 45,
      autopay: false,
      at: when(13),
    };
    s.run.summary = "Confirmed PAY-EXAMPLE.";
    s.run.steps[3].output = s.run.summary;
    s.messages[5].text = s.run.summary;
    s.remote[5].content.text = s.run.summary;
    s.a.action = "payment";
    s.a.amountUsd = 45;
    refreshPrompt(s);
  }
  const typed = sample();
  paid(typed);
  expect(await typed.check()).toBe("verified");
  const tap = likeSample();
  paid(tap);
  expect(await tap.check()).not.toBe("verified");
  expect(tap.lookup).not.toHaveBeenCalled();
});

it("rejects invalid local like evidence before any provider lookup", async () => {
  const mutations: Array<(s: ReturnType<typeof likeSample>) => void> = [
    (s) => delete s.local.privateKind,
    (s) => delete s.local.reactionSource,
    (s) => Object.assign(s.local, { reactionSource: "console" }),
    (s) => (s.local.text = "Yes"),
    (s) => (s.local.reactionTo = s.messages[3].id),
    (s) => (s.local.reactionTo = "offer"),
    (s) => delete s.local.photonOrigin,
    (s) => (s.local.photonOrigin!.personId = "other"),
    (s) => (s.local.photonOrigin!.senderId = "other"),
    (s) => (s.local.photonOrigin!.spaceId = "other"),
    (s) => (s.local.photonOrigin!.projectId = "other"),
    (s) => (s.local.photonOrigin!.sentAt = when(5)),
    (s) => (s.local.photonOrigin!.sentAt = when(13)),
    (s) => s.messages.push({ ...s.local, id: "replayed-tap" }),
    (s) =>
      s.messages.push({ ...s.messages[1], providerId: "ask", id: "other" }),
    (s) =>
      s.messages.push({ ...s.messages[1], providerId: "tap", id: "other" }),
    (s) => s.db.approvals.push({ ...s.a, runId: "other", id: "reused" }),
    (s) => (s.a.amountUsd = 1),
    (s) => (s.a.expiresAt = when(10)),
    (s) => (s.messages[3].text = "A different review"),
    (s) => (s.run.careReceipt!.at = when(9)),
    (s) => (s.messages[5].text = "Confirmed APT-OTHER."),
  ];
  for (const change of mutations) {
    const s = likeSample();
    change(s);
    expect(await s.check(), String(change)).not.toBe("verified");
    expect(s.lookup, String(change)).not.toHaveBeenCalled();
  }
});

it("requires the exact remote native like, sender, delivered parent and receipt", async () => {
  const mutations: Array<(s: ReturnType<typeof likeSample>) => void> = [
    (s) => (s.tap.id = "another-tap"),
    (s) => (s.tap.parentMessageId = "offer"),
    (s) => (s.tap.content.kind = "emoji"),
    (s) => (s.tap.content.reaction = "love"),
    (s) => Object.assign(s.tap.content, { text: "yes" }),
    (s) => Object.assign(s.tap.content, { action: "remove" }),
    (s) => Object.assign(s.tap, { content: { type: "text", text: "👍" } }),
    (s) => Object.assign(s.tap, { deletedAt: when(12) }),
    (s) => (s.tap.projectId = "other"),
    (s) => (s.tap.platform = "sms"),
    (s) => (s.tap.status = "delivered"),
    (s) => (s.tap.sentBy.kind = "agent"),
    (s) => (s.tap.sentBy.id = "other"),
    (s) => (s.tap.receivedBy.id = "other"),
    (s) => Object.assign(s.tap.receivedBy, { kind: "human" }),
    (s) => Object.assign(s.tap, { addressedTo: { id: "other" } }),
    (s) => Object.assign(s.tap.sentBy, { projectId: "other" }),
    (s) => Object.assign(s.tap.space, { participantIds: ["tester", "other"] }),
    (s) => Object.assign(s.tap.space, { participantIds: ["tester", "tester"] }),
    (s) => (s.tap.space.id = "other"),
    (s) => (s.tap.space.kind = "group"),
    (s) => (s.tap.createdAt = when(9)),
    (s) => (s.tap.timestamps.receivedAt = when(7)),
    (s) => (s.tap.timestamps.receivedAt = when(11)),
    (s) => Object.assign(s.tap, { parentMessageId: undefined }),
    (s) => (s.remote[3].content.text = "Different question"),
    (s) => (s.remote[3].timestamps.deliveredAt = when(11)),
    (s) => (s.remote[5].status = "accepted"),
    (s) => (s.remote[5].content.text = "Confirmed APT-OTHER."),
  ];
  for (const change of mutations) {
    const s = likeSample("poll");
    change(s);
    expect(await s.check(), String(change)).not.toBe("verified");
  }
});

it("keeps typed approvals separate from reaction evidence", async () => {
  const yes = sample();
  yes.a.allowLike = true;
  refreshPrompt(yes);
  expect(await yes.check()).toBe("verified");
  Object.assign(yes.remote[4], { parentMessageId: "ask" });
  expect(await yes.check()).toBe("verified");
  Object.assign(yes.remote[4], { parentMessageId: "offer" });
  expect(await yes.check()).not.toBe("verified");

  const emoji = sample();
  emoji.messages[4].text = emoji.remote[4].content.text = "👍";
  expect(await emoji.check()).not.toBe("verified");
  expect(emoji.lookup).not.toHaveBeenCalled();

  const typed = sample();
  Object.assign(typed.remote[4], {
    parentMessageId: "ask",
    content: { type: "reaction", kind: "native", reaction: "like" },
  });
  expect(await typed.check()).not.toBe("verified");
});

it("matches every human turn and delivered notification by remote ID", async () => {
  const { check, lookup } = sample();
  expect(await check()).toBe("verified");
  expect(lookup.mock.calls.map((x) => x[0])).toEqual([
    "first",
    "offer",
    "selected",
    "ask",
    "yes",
    "result",
  ]);
});
it("selects the latest matching run only in the current demo", async () => {
  const { db, run, check, lookup } = sample();
  expect(currentPhoneTask(db, booking).run).toBe(run);
  db.scenarios.me = 1;
  expect(currentPhoneTask(db, booking).run).toBeUndefined();
  expect(await check()).toBe("unverified_run");
  const latest: Run = { ...run, id: "new", scenario: 1, status: "failed" };
  db.runs.push(
    { ...run, id: "ok", scenario: 1 },
    latest,
    { ...run, id: "other", scenario: 1, userId: "other" },
    { ...run, id: "different", scenario: 1, choreId: form },
  );
  expect(currentPhoneTask(db, booking).run).toBe(latest);
  expect(await check()).toBe("unverified_run");
  expect(lookup).not.toHaveBeenCalled();
});
it("does not reuse an earlier success while a new clinic choice is pending", async () => {
  const { db, run, check, lookup } = sample();
  for (const stage of ["slot", "task", "which", "details"] as const) {
    db.careDialog = { id: "new", stage, at: when(25) };
    const pending = stage === "slot" || stage === "task";
    expect(currentPhoneTask(db, booking)).toEqual({
      choicePending: pending,
      run: pending ? undefined : run,
    });
    expect(currentPhoneTask(db, form).choicePending).toBe(stage !== "slot");
    expect(currentPhoneTask(db, pay).choicePending).toBe(false);
    if (pending) expect(await check()).toBe("unverified_run");
  }
  expect(lookup).not.toHaveBeenCalled();
});
it("rejects inconsistent local evidence before querying the provider", async () => {
  const mutations: Array<(s: ReturnType<typeof sample>) => void> = [
    (s) => (s.messages[0].at = "invalid"),
    (s) => (s.messages[1].at = when(5)),
    (s) => (s.messages[2].at = when(6)),
    (s) => (s.run.startedAt = when(8)),
    (s) => (s.run.steps[0].at = when(7)),
    (s) => (s.run.steps[1].at = when(8)),
    (s) => (s.messages[3].at = when(5)),
    (s) => (s.messages[4].at = when(14)),
    (s) => (s.run.steps[2].at = when(8)),
    (s) => (s.run.steps[2].at = when(13)),
    (s) => (s.run.steps[3].at = when(9)),
    (s) => (s.run.endedAt = when(12)),
    (s) => (s.messages[5].at = when(11)),
  ];
  for (const change of mutations) {
    const s = sample();
    change(s);
    expect(await s.check()).toBe("out_of_order");
    expect(s.lookup).not.toHaveBeenCalled();
  }
});
it("bounds remote times against receipt and send logs without penalizing transit time", async () => {
  const lateReply = sample();
  lateReply.remote[4].createdAt = when(14);
  expect(await lateReply.check()).toBe("out_of_order");
  const earlyResult = sample();
  earlyResult.remote[5].createdAt = when(11);
  earlyResult.remote[5].timestamps.deliveredAt = when(12);
  expect(await earlyResult.check()).toBe("out_of_order");
  for (const offset of [-2_000, 2_000]) {
    const skewed = sample();
    const shift = (at: string) =>
      new Date(Date.parse(at) + offset).toISOString();
    for (const message of skewed.remote) {
      message.createdAt = shift(message.createdAt);
      message.timestamps.deliveredAt = shift(message.timestamps.deliveredAt);
    }
    expect(await skewed.check()).toBe("verified");
  }
  const delayed = sample();
  delayed.remote[0].createdAt = when(-30);
  delayed.remote[5].createdAt = when(40);
  delayed.remote[5].timestamps.deliveredAt = when(60);
  expect(await delayed.check()).toBe("verified");
});
it("keeps partial, mixed, mock and ambiguous local records unverified", async () => {
  const mutations: Array<(s: ReturnType<typeof sample>) => void> = [
    (s) => delete s.run.photonRequestIds,
    (s) => (s.run.photonRequestIds = ["selected"]),
    (s) => (s.run.worker = "host"),
    (s) => (s.run.mode = "chrome"),
    (s) => (s.a.decidedBy = "web"),
    (s) => (s.a.careHash = "modified"),
    (s) => (s.messages[1].mocked = true),
    (s) => (s.messages[5].failed = true),
    (s) => delete s.messages[5].providerId,
    (s) => (s.messages[5].replyTo = "replay"),
    (s) => s.messages.push({ ...s.messages[3] }),
    (s) => (s.messages[4].text = "no"),
    (s) => (s.run.careReceipt!.at = when(2)),
    (s) => (s.messages[3].text = "Different slot"),
    (s) => (s.messages[5].text = "Confirmed APT-OTHER."),
  ];
  for (const change of mutations) {
    const s = sample();
    change(s);
    expect(await s.check()).not.toBe("verified");
    expect(s.lookup).not.toHaveBeenCalled();
  }
});
it("does not count acceptance, stale decisions, foreign messages or a different receipt", async () => {
  for (const change of [
    (s: ReturnType<typeof sample>) => (s.remote[5].status = "accepted"),
    (s: ReturnType<typeof sample>) => (s.remote[4].createdAt = when(6)),
    (s: ReturnType<typeof sample>) => (s.remote[4].sentBy.id = "other"),
    (s: ReturnType<typeof sample>) => (s.remote[4].projectId = "other"),
    (s: ReturnType<typeof sample>) => (s.remote[0].receivedBy.id = "other"),
    (s: ReturnType<typeof sample>) =>
      (s.remote[3].timestamps.deliveredAt = when(14)),
    (s: ReturnType<typeof sample>) => (s.remote[2].space.id = "elsewhere"),
    (s: ReturnType<typeof sample>) =>
      (s.remote[5].content.text = "Confirmed APT-OTHER."),
  ]) {
    const s = sample();
    change(s);
    expect(await s.check()).not.toBe("verified");
  }
});
it("requires a real browser observation, model span and a single matching commit", () => {
  const { run } = sample();
  const spans = [
    "notte.observe",
    "chat model",
    "florence.review",
    "florence.asked",
    "florence.approved",
    "browser.commit",
    "florence.verified",
  ].map((name, i) => ({
    name,
    span_kind: i === 1 ? "LLM" : "TOOL",
    span_start_time: when([5, 5, 6, 7, 11, 12, 14][i]),
    output: i === 6 ? JSON.stringify(run.summary) : null,
  }));
  const t = {
    trace_id: run.traceId,
    session_id: run.id,
    spans: [...spans].reverse(),
  };
  expect(verifyPhoneTrace(run, t)).toBe(true);
  for (const bad of [
    { ...t, session_id: "other" },
    { ...t, trace_id: "other" },
    { ...t, spans: [...spans, spans[5]] },
    { ...t, spans: spans.slice(1) },
    { ...t, spans: spans.filter((s) => s.span_kind !== "LLM") },
    {
      ...t,
      spans: [
        ...spans.slice(0, -1),
        { ...spans.at(-1), output: "Wrong reference" },
      ],
    },
  ]) {
    expect(verifyPhoneTrace(run, bad)).toBe(false);
  }
});
