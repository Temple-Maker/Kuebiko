import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { config } from "../lib/config";
import { acceptTapback } from "../lib/adapters/tapback";
import { update, read, type DB } from "../lib/store";
import {
  affirmative,
  handleReservationText as handle,
  handleReservationLike,
  isReservationPreview,
  pendingReservationParent,
  previewReservation,
  parseReservationSuccess,
  verifyFreeEvent,
} from "../lib/personal/reservation";

// Isolated ledger and synthetic messages only, including admission to the
// mocked Photon conversation. No environment credentials or real transports.
vi.mock("../lib/config", () => ({
  config: {
    dataDir: "",
    photon: {
      mock: false,
      apiKey: "fixture",
      webhookSecret: "fixture",
      projectId: "project",
      spaceId: "space",
    },
  },
}));
vi.mock("../lib/adapters/notify", () => ({ notify: vi.fn() }));
const s = {
  alias: "Coach",
  username: "example-coach",
  slug: "intro",
  eventTypeId: 12,
  attendeeName: "Test Person",
  attendeeEmail: "user@example.test",
  free: true as const,
};
const link = "https://cal.com/example-coach/intro";
const zone = "America/Los_Angeles";
const choose = "Which time works for you?";
const approve =
  "Should I book this time and share your details with Cal.com and the host?";
const start = "2026-12-14T18:00:00.000Z";
const end = "2026-12-14T18:30:00.000Z";
const owner = { id: 7, username: s.username };
const attendee = {
  name: s.attendeeName,
  email: s.attendeeEmail,
  timeZone: zone,
};
const location = { type: "integration", integration: "cal-video" };
const event = {
  id: s.eventTypeId,
  slug: s.slug,
  ownerId: owner.id,
  users: [owner],
  hidden: false,
  recurrence: null,
  bookingRequiresAuthentication: false,
  isInstantEvent: false,
  bookingUrl: link,
  lengthInMinutes: 30,
  locations: [location],
  price: 0,
  currency: "usd",
  metadata: {},
  bookingFields: [
    { field: "name", required: true },
    { field: "email", required: true },
  ],
};
const accepted = {
  uid: "example-ref",
  status: "accepted",
  attendees: [attendee],
  hosts: [owner],
  eventType: { id: s.eventTypeId, slug: s.slug },
  start,
  end,
  duration: 30,
  location: "https://app.cal.com/video/example-ref",
};
const transport = vi.fn<typeof fetch>();
let remote: Record<string, unknown>;
let result: Record<string, unknown>;
let slots: string[];
let seq: number;
const posts = () =>
  transport.mock.calls.filter(([, init]) => init?.method === "POST");
const success = (data: unknown) => Response.json({ status: "success", data });

beforeEach(() => {
  config.dataDir = mkdtempSync(join(tmpdir(), "reservation-test-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T15:00:00Z"));
  vi.stubEnv("KUEBIKO_CAL_EVENT", JSON.stringify(s));
  vi.stubEnv("KUEBIKO_SCHEDULES", undefined);
  vi.stubEnv("CAL_API_KEY", undefined);
  vi.stubEnv("PHOTON_SENDER_ID", "line");
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  config.photon.mock = false;
  update((db) => {
    db.photonSpace = { personId: "human", spaceId: "space", senderId: "line" };
  });
  remote = structuredClone(event);
  result = structuredClone(accepted);
  slots = [start];
  seq = 0;
  vi.stubGlobal("fetch", transport);
  transport.mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v2/slots") return success({ "2026-12-14": slots });
    if (url.pathname === "/v2/event-types") return success([remote]);
    if (url.pathname === "/v2/bookings" && init?.method === "POST")
      return success(result);
    throw Error("Unexpected request");
  });
});
afterEach(() => {
  rmSync(config.dataDir, { recursive: true, force: true });
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  transport.mockReset();
});

function inbound(text: string) {
  vi.setSystemTime(Date.now() + 1000);
  const photonId = "in-" + ++seq;
  const sentAt = new Date().toISOString();
  update((db) =>
    db.messages.push({
      id: photonId,
      text,
      at: sentAt,
      channel: "photon",
      direction: "in",
      photonOrigin: {
        personId: "human",
        spaceId: "space",
        senderId: "line",
        projectId: "project",
        sentAt,
      },
    }),
  );
  return { by: "photon", sentAt, photonId };
}
async function phone(text: string) {
  const ctx = inbound(text);
  const answer = await handle(text, ctx);
  if (answer)
    update((db) =>
      db.messages.push({
        id: "out-" + ctx.photonId,
        providerId: "provider-" + ctx.photonId,
        direction: "out",
        channel: "photon",
        at: new Date().toISOString(),
        replyTo: ctx.photonId,
        mocked: false,
        text: answer,
      }),
    );
  return answer;
}
type Fixture = DB & {
  calReservations?: {
    draft?: { review?: { code: string; start: number }; choices: number[] };
    claims: { parentId?: string }[];
  };
};
function legacyCode() {
  const code = (read() as Fixture).calReservations?.draft?.review?.code;
  expect(code).toMatch(/^[a-f0-9]{6}$/);
  return "confirm reservation " + code;
}

async function review() {
  const offer = await phone("reserve with Coach");
  expect(offer).toContain("1. Mon, Dec 14, 10:00 AM PST");
  expect(offer).toContain(link);
  expect(offer).not.toContain(s.attendeeEmail);
  const preview = await phone("reserve option 1");
  for (const field of [
    link,
    s.attendeeName,
    s.attendeeEmail,
    "30 minutes",
    "Fee 0 USD",
    "10:00 AM PST",
    zone,
    "Cal Video",
    "Nothing is booked yet.",
    "expires in 5 minutes",
    approve,
  ])
    expect(preview).toContain(field);
  expect(preview).toMatch(/^Review a real booking with Coach/);
  expect(preview).not.toMatch(
    /confirm reservation|cancel reservation draft|reply|like this message|text “/i,
  );
  return legacyCode();
}

it.each([
  "Book with Coach",
  "Could you set up a call with Coach?",
  "I’d like to book a meeting with Coach, please.",
  "Please schedule me an appointment with Coach",
])(
  "offers times for a natural request to the exact configured provider: %s",
  async (text) => {
    const list = await phone(text);
    expect(list).toContain(choose);
    expect(list).not.toMatch(/reply|text “|reserve option/i);
    expect(list).not.toContain(s.attendeeEmail);
    expect(await phone("The first one, please.")).toContain(approve);
    expect(posts()).toHaveLength(0);
  },
);

it("leaves read-only availability, other providers and dated requests to their own handlers", async () => {
  for (const text of [
    "Check availability for Coach",
    "Book with Coach West",
    "Book with Coach or Another",
    "Can you set up a call with Bright Steps?",
    "Could you book a call with Coach tomorrow at 10 am?",
    "Reserve with Coach tomorrow at 10 am",
    "Book with Coach unless it’s raining",
    "Don't book with Coach",
  ])
    expect(await phone(text)).toBeUndefined();
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  "Yes, please!",
  "yeah",
  "yep",
  "Yup, thanks",
  "Sure!",
  "ok",
  "Okay, please do.",
  "Please do",
  "Go ahead",
  "Sure thing!",
  "Yes!!",
  "Looks good",
  "Please schedule it for me",
  "Yes, go ahead and book it",
  "Book it, please!",
  "Sounds good",
  "That time works for me",
  "Let’s do it",
])("uses %s once only for a current signed review", async (answer) => {
  expect(affirmative(answer)).toBe(true);
  expect(await phone(answer)).toBeUndefined();
  await review();
  const parentMessageId = read().messages.at(-1)!.providerId;
  const ctx = { ...inbound(answer), parentMessageId };
  expect(await handle(answer, ctx)).toContain("confirmed your booking");
  await handle(answer, ctx);
  expect(posts()).toHaveLength(1);
  expect((read() as Fixture).calReservations?.claims[0].parentId).toBe(
    parentMessageId,
  );
});

it.each([
  "no thanks",
  "No, thank you.",
  "nope",
  "not now",
  "Never mind",
  "Please don’t",
  "Don’t book it",
  "Cancel it, please",
  "Let's skip it",
])("declines an open list or review with %s", async (answer) => {
  expect(affirmative(answer)).toBe(false);
  await phone("Book with Coach");
  expect(await phone(answer)).toContain("cleared");
  const code = await review();
  expect(await phone(answer)).toContain("cleared");
  expect(pendingReservationParent(read())).toBeUndefined();
  await phone(code);
  expect(posts()).toHaveLength(0);
});

it("treats an affirmative to one opening as a selection only", async () => {
  await phone("Book with Coach");
  expect(await phone("that works")).toContain(approve);
  expect(posts()).toHaveLength(0);
  expect(await phone("Yes, please")).toContain("confirmed your booking");
  expect(posts()).toHaveLength(1);
});

it("does not guess which of several times a positive response means", async () => {
  slots = [start, end];
  await phone("Book with Coach");
  const question = await phone("sounds good");
  expect(question).toContain(choose);
  expect(question).not.toContain(s.attendeeEmail);
  expect((read() as Fixture).calReservations?.draft?.review).toBeUndefined();
  expect(await phone("the second one")).toContain("10:30 AM PST");
  expect(posts()).toHaveLength(0);
});

it("checks the signed words even when two different replies would each be affirmative", async () => {
  await review();
  expect(await handle("sure", inbound("yes"))).toContain("paired phone");
  expect(transport).toHaveBeenCalledTimes(2);
});

it.each([
  "2",
  "the second one",
  "Second",
  "option 2",
  "Please book the second one",
  "The 2nd one, please!",
  "Number two",
  "I’ll take the second slot",
  "The second time works for me",
  "Let's go with #2",
  "2 please",
])("selects only the displayed time with %s", async (pick) => {
  slots = ["2026-12-14T17:00:00Z", start, end];
  const list = await phone("reserve with Coach");
  expect(list).toContain(choose);
  expect(list).not.toContain("reserve option");
  expect(pendingReservationParent(read())).toBeUndefined();
  const preview = await phone(pick);
  expect(preview).toContain("10:00 AM PST");
  expect(preview).toContain(approve);
  expect(preview).not.toContain(legacyCode());
  expect(posts()).toHaveLength(0);
  const parentId = read().messages.at(-1)!.providerId;
  const ctx = { ...inbound("Yes!"), parentMessageId: parentId };
  const replies = await Promise.all([handle("Yes!", ctx), handle("Yes!", ctx)]);
  expect(replies.join(" ")).toContain("confirmed your booking");
  expect(posts()).toHaveLength(1);
  expect(JSON.parse(String(posts()[0][1]?.body)).start).toBe(start);
  expect((read() as Fixture).calReservations?.claims[0].parentId).toBe(
    parentId,
  );
});

it("checks the planner's ordinal against the already displayed times without re-sorting", async () => {
  slots = ["2026-12-14T17:00:00Z", start, end];
  await phone("reserve with Coach");
  const parentMessageId = read().messages.at(-1)!.providerId;
  slots = [start, end]; // The second entry in a fresh response has changed.
  const text = "the second one";
  const prompt = await previewReservation(
    text,
    { ...inbound(text), parentMessageId },
    start,
  );
  expect(prompt).toContain("Review a real booking with Coach");
  expect(prompt).toContain("10:00 AM PST");
  expect(transport).toHaveBeenCalledTimes(2);
  expect(posts()).toHaveLength(0);
});

it.each([
  "no offer",
  "other time",
  "wrong thread",
  "expired",
  "later offer",
  "unconfirmed",
  "changed provider",
])("refuses an ordinal preview with %s", async (issue) => {
  slots = ["2026-12-14T17:00:00Z", start, end];
  if (issue !== "no offer") await phone("reserve with Coach");
  const parent = read().messages.at(-1)?.providerId;
  if (issue === "expired") vi.setSystemTime(Date.now() + 300000);
  if (issue === "unconfirmed")
    update((db) => {
      delete db.messages.at(-1)!.providerId;
    });
  if (issue === "changed provider")
    vi.stubEnv("KUEBIKO_CAL_EVENT", JSON.stringify({ ...s, alias: "Another" }));
  if (issue === "later offer")
    update((db) => {
      db.messages.push({
        ...db.messages.at(-1)!,
        text: "Next openings for Another",
        id: "new",
        replyTo: "newChoice",
        providerId: "other",
      });
    });
  const text = "the second one";
  const ctx = {
    ...inbound(text),
    parentMessageId: issue === "wrong thread" ? "wrong" : parent,
  };
  const answer = await previewReservation(
    text,
    ctx,
    issue === "other time" ? end : start,
  );
  expect(answer).not.toContain(s.attendeeEmail);
  expect(answer).not.toContain(approve);
  expect((read() as Fixture).calReservations?.draft?.review).toBeUndefined();
  expect(transport).toHaveBeenCalledTimes(issue === "no offer" ? 0 : 2);
});

it("does not choose from an older list behind another provider's openings", async () => {
  slots = [start, end];
  await phone("reserve with Coach");
  update((db) => {
    db.messages.push({
      ...db.messages.at(-1)!,
      text: "Next openings for Other",
      id: "other",
      providerId: "other-provider",
      replyTo: "unrelated",
    });
  });
  expect(await phone("reserve option 2")).not.toContain(s.attendeeEmail);
  expect(posts()).toHaveLength(0);
});

it("keeps plain replies scoped to a current list or review", async () => {
  for (const text of ["2", "yes", "no", "cancel", "the second one", "👍"])
    expect(await phone(text)).toBeUndefined();
  expect(transport).not.toHaveBeenCalled();
  await phone("reserve with Coach");
  expect(await phone("Cancel.")).toContain("cleared");
  expect(await phone("1")).toBeUndefined();
  const code = await review();
  expect(await phone("No!")).toContain("cleared");
  expect(await phone("yes")).toBeUndefined();
  await phone(code);
  expect(posts()).toHaveLength(0);
});

it.each([
  "yes?",
  "yes but later",
  "no, yes",
  "yes 2",
  "2 or 3",
  "👍",
  "👍🏽",
  "Yes, please?",
  "yes...",
  "not sure",
  "no problem",
  "maybe",
  "please",
  "yes, unless it costs money",
  "sure but don't share my email",
  "yes\nwait",
  "Okay, cancel",
  "Go ahead if it's free",
  "I said yes",
  "‘yes’",
  "book the second or third one",
])("does not infer approval from %s", async (text) => {
  await review();
  expect(affirmative(text)).toBe(false);
  expect(await phone(text)).toBeUndefined();
  expect(posts()).toHaveLength(0);
});

it.each(["selection", "approval"])(
  "rejects a %s on the wrong iMessage parent",
  async (step) => {
    await phone("reserve with Coach");
    if (step === "approval") await phone("1");
    const text = step === "selection" ? "1" : "yes";
    const answer = await handle(text, {
      ...inbound(text),
      parentMessageId: "another",
    });
    expect(answer).not.toContain(s.attendeeName);
    expect(answer).not.toContain("confirmed your booking");
    expect(transport).toHaveBeenCalledTimes(2);
  },
);

it.each([
  "not accepted",
  "mocked",
  "failed",
  "expired",
  "changed choices",
  "intervening question",
])("refuses a number if the list is %s", async (cause) => {
  await phone("reserve with Coach");
  update((db: Fixture) => {
    const row = db.messages.at(-1)!;
    if (cause === "not accepted") delete row.providerId;
    if (cause === "failed") row.failed = true;
    if (cause === "mocked") row.mocked = true;
    if (cause === "changed choices")
      db.calReservations!.draft!.choices[0] = Date.parse(end);
    if (cause === "intervening question")
      db.messages.push({
        ...row,
        id: "question",
        text: "Which one?",
        replyTo: "else",
        providerId: "different",
      });
  });
  if (cause === "expired") vi.setSystemTime(Date.now() + 300000);
  const result = await phone("1");
  if (cause === "intervening question") expect(result).toBeUndefined();
  expect(result ?? "").not.toContain(s.attendeeName);
  expect((read() as Fixture).calReservations?.draft?.review).toBeUndefined();
  expect(transport).toHaveBeenCalledTimes(2);
});

function nativeLike(parentMessageId: string) {
  vi.setSystemTime(Date.now() + 1000);
  return {
    type: "message.received",
    data: {
      projectId: "project",
      object: {
        id: "signed-like",
        platform: "imessage",
        parentMessageId,
        createdAt: new Date().toISOString(),
        space: {
          kind: "direct",
          id: "space",
          participantIds: ["human", "line"],
        },
        sentBy: { kind: "human", id: "human" },
        receivedBy: { id: "line" },
        content: { type: "reaction", kind: "native", reaction: "like" },
      },
    },
  };
}

it("binds an actual native like to the sole accepted parent and consumes it once", async () => {
  await review();
  const db = read(),
    row = db.messages.at(-1)!;
  expect(pendingReservationParent(db)).toBe(row);
  expect(isReservationPreview(db, row)).toBe(true);
  expect(isReservationPreview(db, db.messages[1])).toBe(false);
  expect(acceptTapback(nativeLike(db.messages[1].providerId!))).toBeUndefined();
  const event = nativeLike(row.providerId!);
  const decision = acceptTapback(event)?.reservation;
  expect(decision?.parent).toBe(row.providerId);
  expect(acceptTapback(event)).toBeUndefined();
  expect(pendingReservationParent(read())).toBeUndefined();
  const ctx = {
    by: "photon",
    photonId: decision!.photonId,
    sentAt: decision!.sentAt,
    parentMessageId: decision!.parent,
  };
  expect(await handleReservationLike(row.providerId!, ctx)).toContain(
    "confirmed your booking",
  );
  await handleReservationLike(row.providerId!, ctx);
  expect(posts()).toHaveLength(1);
  expect((read() as Fixture).calReservations?.claims[0].parentId).toBe(
    row.providerId,
  );
});

it.each([
  "typed emoji",
  "different parent",
  "changed stored reaction",
  "disabled",
])("rejects %s as native approval", async (mode) => {
  await review();
  const parentId = read().messages.at(-1)!.providerId!;
  const ctx = inbound("👍");
  if (mode !== "typed emoji")
    update((db) => {
      const m = db.messages.at(-1)!;
      m.privateKind = "reaction";
      m.reactionTo = mode === "changed stored reaction" ? "other" : parentId;
    });
  if (mode === "disabled") vi.stubEnv("KUEBIKO_RICH_MESSAGES", "0");
  await handleReservationLike(
    mode === "different parent" ? "other" : parentId,
    ctx,
  );
  expect(transport).toHaveBeenCalledTimes(2);
});

it("offers yes and no without native reactions when rich messages are off", async () => {
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "0");
  await review();
  expect(read().messages.at(-1)?.text).not.toContain("like this message");
  expect(pendingReservationParent(read())).toBeUndefined();
  expect(await phone("yes")).toContain("confirmed your booking");
  expect(posts()).toHaveLength(1);
});

it.each([
  "mocked",
  "failed",
  "expired",
  "missing ID",
  "duplicate ID",
  "edited preview",
  "altered time",
  "wrong origin",
  "intervening turn",
  "newer prompt",
  "wrong pin",
  "changed config",
])("blocks a short yes and polling with %s", async (cause) => {
  await review();
  if (cause === "expired") vi.setSystemTime(Date.now() + 300000);
  if (cause === "changed config")
    vi.stubEnv(
      "KUEBIKO_CAL_EVENT",
      JSON.stringify({ ...s, attendeeName: "Someone Else" }),
    );
  if (cause === "intervening turn") inbound("help");
  update((db: Fixture) => {
    const row = db.messages.at(-1)!;
    if (cause === "mocked") row.mocked = true;
    if (cause === "failed") row.failed = true;
    if (cause === "missing ID") delete row.providerId;
    if (cause === "duplicate ID") db.messages[1].providerId = row.providerId;
    if (cause === "edited preview") row.text += " extra";
    if (cause === "altered time")
      db.calReservations!.draft!.review!.start = Date.parse(end);
    if (cause === "wrong origin")
      db.messages.at(-2)!.photonOrigin!.personId = "other";
    if (cause === "wrong pin") db.photonSpace!.personId = "other";
    if (cause === "newer prompt")
      db.messages.push({
        ...row,
        id: "new",
        providerId: "different",
        text: "Continue?",
        replyTo: "other",
      });
  });
  expect(pendingReservationParent(read())).toBeUndefined();
  const result = await phone("yes");
  if (cause === "newer prompt") expect(result).toBeUndefined();
  expect(transport).toHaveBeenCalledTimes(2);
});

it.each(["unsigned", "other sender", "stale", "tampered time", "reused ID"])(
  "rejects an %s inbound yes",
  async (cause) => {
    await review();
    const ctx = inbound("yes");
    update((db) => {
      const row = db.messages.at(-1)!;
      if (cause === "unsigned") delete row.photonOrigin;
      if (cause === "other sender") row.photonOrigin!.senderId = "else";
      if (cause === "stale")
        ctx.sentAt = row.photonOrigin!.sentAt = new Date(
          Date.now() - 3000,
        ).toISOString();
      if (cause === "tampered time")
        ctx.sentAt = new Date(Date.now() - 1).toISOString();
      if (cause === "reused ID") db.messages.push({ ...row });
    });
    await handle("yes", ctx);
    expect(transport).toHaveBeenCalledTimes(2);
  },
);

it.each([
  "clinic dialog",
  "clinic approval",
  "run",
  "mail",
  "contact",
  "callback",
  "phone",
  "web",
  "corrupt state",
])("leaves competing %s decisions untouched", async (kind) => {
  await review();
  update((db) => {
    if (kind === "clinic dialog")
      Object.assign(db, { careDialog: { id: "test" } });
    if (kind === "clinic approval")
      Object.assign(db, { approvals: [{ status: "pending" }] });
    if (kind === "run") Object.assign(db, { runs: [{ status: "running" }] });
    const row = db.messages[1];
    if (kind === "callback")
      Object.assign(row, { callbackOffer: { expiresAt: Date.now() + 30000 } });
    if (kind === "phone")
      Object.assign(row, { phoneOffer: { host: "example.test" } });
  });
  const save = (name: string, body: unknown) =>
    writeFileSync(join(config.dataDir, name), JSON.stringify(body));
  if (kind === "mail")
    save("mailbox.json", { draft: { createdAt: Date.now() } });
  if (kind === "contact")
    save("contact-email.json", { draft: { created: Date.now() } });
  if (kind === "corrupt state")
    writeFileSync(join(config.dataDir, "contact-email.json"), "{");
  if (kind === "web") {
    const id = "web_123456789abc";
    mkdirSync(join(config.dataDir, "web-tasks", id), { recursive: true });
    save("web-tasks/current.json", { id });
    save("web-tasks/" + id + "/status.json", { status: "needs_input" });
  }
  expect(pendingReservationParent(read())).toBeUndefined();
  // A routed "yes" must not fall through to a second approval handler.
  expect(await phone("yes")).toBeTruthy();
  expect(transport).toHaveBeenCalledTimes(2);
});

it.each(["changed parent", "new message", "other decision", "expired", "fee"])(
  "rechecks a short approval after the final reads with %s",
  async (cause) => {
    await review();
    transport.mockImplementationOnce(async () => {
      if (cause === "fee") remote.price = 1;
      if (cause === "expired") vi.setSystemTime(Date.now() + 300000);
      update((db) => {
        if (cause === "other decision")
          Object.assign(db, { approvals: [{ status: "pending" }] });
        const prompt = db.messages.at(-2)!;
        if (cause === "changed parent") prompt.providerId = "different";
        if (cause === "new message")
          db.messages.push({
            ...prompt,
            id: "new",
            replyTo: "other",
            providerId: "different",
          });
      });
      return success({ "2026-12-14": [start] });
    });
    await phone("yes");
    expect((read() as Fixture).calReservations?.draft).toBeUndefined();
    await phone("yes");
    expect(posts()).toHaveLength(0);
  },
);

it("requires an exact preview, rechecks the live event and uses one fixed-host POST", async () => {
  const confirm = await review();
  expect(posts()).toHaveLength(0);
  for (const text of [
    "yes",
    "no",
    "help",
    "book with Coach",
    "1",
    "reserve an appointment",
  ])
    expect(await handle(text, { by: "web" })).toBeUndefined();
  for (const text of [
    confirm + " please",
    confirm + "!",
    "confirm reservation",
  ])
    await phone(text);
  expect(posts()).toHaveLength(0);
  expect(await phone(confirm)).toContain("Reference example-ref");
  expect(
    transport.mock.calls.map(([input, init]) => {
      const url = new URL(String(input));
      expect(url.origin).toBe("https://api.cal.com");
      expect(init).toMatchObject({
        redirect: "error",
        credentials: "omit",
        cache: "no-store",
      });
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      const headers = new Headers(init?.headers);
      expect(headers.has("authorization")).toBe(false);
      if (url.pathname === "/v2/slots") {
        expect(url.searchParams.get("eventTypeId")).toBe("12");
        expect(url.searchParams.get("timeZone")).toBe(zone);
      }
      if (url.pathname === "/v2/event-types")
        expect(Object.fromEntries(url.searchParams)).toEqual({
          username: s.username,
          eventSlug: s.slug,
        });
      return [init?.method, url.pathname, headers.get("cal-api-version")];
    }),
  ).toEqual([
    ["GET", "/v2/slots", "2024-09-04"],
    ["GET", "/v2/event-types", "2026-06-12"],
    ["GET", "/v2/slots", "2024-09-04"],
    ["GET", "/v2/event-types", "2026-06-12"],
    ["POST", "/v2/bookings", "2026-02-25"],
  ]);
  expect(JSON.parse(String(posts()[0][1]?.body))).toEqual({
    eventTypeId: 12,
    start,
    attendee,
    location,
  });
  await phone(confirm);
  expect(posts()).toHaveLength(1);
});

it("keeps unconfigured, unpaired, unsigned and mismatched requests offline", async () => {
  const text = "reserve with Coach";
  const ctx = inbound(text);
  for (const bad of [
    { ...ctx, by: "web" },
    { ...ctx, photonId: "missing" },
    { ...ctx, sentAt: undefined },
    { ...ctx, sentAt: "not a date" },
    { ...ctx, sentAt: new Date(Date.now() + 60_000).toISOString() },
  ])
    expect(await handle(text, bad)).toContain("paired phone");
  expect(await handle("reserve with Another", ctx)).toContain("paired phone");
  config.photon.mock = true;
  expect(await phone(text)).toContain("paired phone");
  config.photon.mock = false;
  await phone("reserve with Unknown");
  for (const value of [
    undefined,
    "{",
    "{}",
    JSON.stringify({ ...s, free: false }),
    JSON.stringify({ ...s, slug: "../other" }),
    JSON.stringify({ ...s, username: "a/b" }),
    JSON.stringify({
      ...s,
      attendeeName: "Person\nconfirm reservation 000000",
    }),
    JSON.stringify({ ...s, eventTypeId: 0 }),
  ]) {
    vi.stubEnv("KUEBIKO_CAL_EVENT", value);
    expect(await phone(text)).toContain("free appointment I can book directly");
  }
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  "cancel",
  "stale",
  "expired",
  "config",
  "sender",
  "unconfirmed",
  "edited",
  "mock",
])("prevents use of a review after %s", async (cause) => {
  const confirm = await review();
  if (cause === "cancel")
    expect(await phone("cancel reservation draft")).toContain("cleared");
  if (cause === "expired") vi.setSystemTime(Date.now() + 300_000);
  if (cause === "config")
    vi.stubEnv(
      "KUEBIKO_CAL_EVENT",
      JSON.stringify({ ...s, attendeeName: "Another Person" }),
    );
  update((db) => {
    if (cause === "sender") db.photonSpace!.personId = "someone";
    if (cause === "unconfirmed") delete db.messages.at(-1)!.providerId;
    if (cause === "mock") db.messages.at(-1)!.mocked = true;
    if (cause === "edited") db.messages.at(-1)!.text = "Other time";
  });
  const ctx = inbound(confirm);
  if (cause === "stale") ctx.sentAt = new Date(Date.now() - 3000).toISOString();
  expect(await handle(confirm, ctx)).not.toContain("confirmed your booking");
  expect(posts()).toHaveLength(0);
});

it.each([
  { price: 1 },
  { price: undefined },
  { price: "0" },
  { hidden: true },
  { metadata: null },
  { requiresPayment: true },
  { addOns: [{ price: 500 }] },
  { seats: { disabled: false } },
  { seats: { seatsPerTimeSlot: 3 } },
  { metadata: { apps: { stripe: { enabled: true } } } },
  { id: 33 },
  { lengthInMinutes: 45 },
  { lengthInMinutesOptions: [30, 60] },
  { bookingUrl: "https://other.test" },
  { users: [{ ...owner, username: "other" }] },
  { locations: [{ type: "address", address: "1 Test Ave", public: true }] },
  { locations: [location, location] },
  { locations: [{ ...location, link: "https://other.test" }] },
  { confirmationPolicy: { disabled: false } },
  { recurrence: {} },
])(
  "blocks changed or unverified terms %j and consumes the review",
  async (change) => {
    const confirm = await review();
    Object.assign(remote, change);
    expect(await phone(confirm)).toContain(link);
    remote = event;
    await phone(confirm);
    expect(posts()).toHaveLength(0);
  },
);

it("rejects a vanished slot and cancellation during the final lookup", async () => {
  const first = await review();
  slots = [end];
  expect(await phone(first)).toContain("didn’t submit");
  slots = [start];
  const second = await review();
  expect(first).not.toBe(second);
  transport.mockImplementationOnce(async () => {
    await phone("cancel reservation draft");
    return success({ "2026-12-14": [start] });
  });
  await phone(second);
  expect(posts()).toHaveLength(0);
});

it("honors a short cancellation and never offers sub-minute choices", async () => {
  const code = await review();
  expect(await phone("cancel reservation")).toContain("cleared");
  await phone(code);
  expect(posts()).toHaveLength(0);
  slots = ["2026-12-14T18:00:30.000Z"];
  expect(await phone("reserve with Coach")).not.toContain(choose);
});

it("previews a specified open time beyond the initial choices and confirms Google Meet once", async () => {
  const meet = { type: "integration", integration: "google-meet" };
  remote.locations = [{ ...meet, credentialId: 123 }];
  remote.confirmationPolicy = { disabled: true };
  remote.seats = { disabled: true };
  result.location = "https://meet.google.com/abc-defg-hij";
  slots = [
    "2026-12-14T15:00Z",
    "2026-12-14T16:00Z",
    "2026-12-14T17:00Z",
    start,
  ];
  const text = "Please schedule Coach on Monday Dec 14 at 10 AM";
  const ctx = inbound(text);
  const prompt = await previewReservation(text, ctx, start);
  expect(prompt).toContain("Google Meet");
  expect(prompt).toContain("10:00 AM PST");
  expect(prompt).toContain(s.attendeeEmail);
  expect(posts()).toHaveLength(0);
  update((db) =>
    db.messages.push({
      id: "preview",
      providerId: "accepted",
      direction: "out",
      channel: "photon",
      at: new Date().toISOString(),
      replyTo: ctx.photonId,
      mocked: false,
      text: prompt,
    }),
  );
  await phone("yes");
  expect(posts()).toHaveLength(1);
  expect(JSON.parse(String(posts()[0][1]?.body)).location).toEqual(meet);
  expect(read().messages.at(-1)?.text).toContain("Reference example-ref");
});

it("checks a public event and parses the accepted receipt without submitting", async () => {
  remote.locations = [
    { type: "integration", integration: "google-meet", credentialId: 7 },
  ];
  remote.seats = { disabled: true };
  remote.confirmationPolicy = { disabled: true };
  remote.bookingFields = [
    { field: "email", slug: "email", required: true, hidden: false },
  ];
  result.location = "https://meet.google.com/abc-defg-hij";
  const verified = await verifyFreeEvent();
  const raw = { status: "success", data: result };
  expect(parseReservationSuccess(raw, verified, start)).toBe("example-ref");
  expect(parseReservationSuccess(raw, verified, Date.parse(start))).toBe(
    "example-ref",
  );
  expect(parseReservationSuccess(raw, verified, end)).toBeUndefined();
  expect(
    parseReservationSuccess({ ...raw, status: "error" }, verified, start),
  ).toBeUndefined();
  expect(
    parseReservationSuccess(raw, verified, start, {
      ...s,
      attendeeName: "Other",
    }),
  ).toBeUndefined();
  expect(posts()).toHaveLength(0);
});

it.each([
  "tomorrow at 10am",
  "Dec 14, 2026 at 10:00 AM",
  "2026-12-14 at 10:00",
  "Monday at 10 am",
])("matches the original Pacific date and time for %s", async (requested) => {
  const text = "Book with Coach " + requested;
  expect(await previewReservation(text, inbound(text), start)).toContain(
    approve,
  );
  expect(posts()).toHaveLength(0);
});

it.each([
  "Book with Other tomorrow at 10am",
  "Please schedule Other tomorrow at 10am",
  "Book with Coach West tomorrow at 10am",
  "Book with Coach Pacific tomorrow at 10am",
  "Book with Coach Monday tomorrow at 10am",
  "Book with Life Coach tomorrow at 10am",
  "Book with Coachman tomorrow at 10am",
  "Book with Coach and Other tomorrow at 10am",
  "Book with Other tomorrow at 10am, not Coach",
  "Book with Coach tomorrow at 10am if Other is unavailable",
  "Book with Coach instead of Other tomorrow at 10am",
  "Book with Coach tomorrow at 10am https://cal.com/other/intro",
  "Book a meeting tomorrow at 10am",
  "Book with them tomorrow at 10 am",
  "Don't book with Coach tomorrow at 10am",
  "Check availability for Coach tomorrow at 10am",
  "Book with Coach tomorrow at 10am PDT",
  "Book with Coach tomorrow at 10am or tomorrow at 11am",
])("refuses to infer a provider or intent from %s", async (text) => {
  const response = await previewReservation(text, inbound(text), start);
  expect(response).toContain("provider");
  expect(response).not.toContain(s.attendeeEmail);
  expect(response).not.toContain(link);
  expect((read() as Fixture).calReservations?.draft).toBeUndefined();
  expect(transport).not.toHaveBeenCalled();
});

it.each([
  "Could you book me an appointment with Dr. O’Neil tomorrow at 10am?",
  "Schedule Dr. O'Neil, Monday Dec 14 at 10 AM PST",
  "Please reserve a meeting tomorrow at 10 AM with DR. O'NEIL",
  "Book with Dr. O’Neil at 10:00 a.m. on Monday",
])("matches the full provider in %s", async (text) => {
  vi.stubEnv(
    "KUEBIKO_CAL_EVENT",
    JSON.stringify({ ...s, alias: "Dr. O’Neil" }),
  );
  vi.stubEnv(
    "KUEBIKO_SCHEDULES",
    JSON.stringify({ "Dr. O'Neil": s.username + "/" + s.slug }),
  );
  const response = await previewReservation(text, inbound(text), start);
  expect(response).toContain("Review a real booking with Dr. O’Neil");
  expect(response).toContain("10:00 AM PST");
  expect(posts()).toHaveLength(0);
});

it("does not switch calendars between availability, preview and approval", async () => {
  const text = "Book with Coach tomorrow at 10 am";
  const conflict = JSON.stringify({ COACH: "other/intro" });
  vi.stubEnv("KUEBIKO_SCHEDULES", conflict);
  expect(await previewReservation(text, inbound(text), start)).toContain(
    "provider",
  );
  expect(transport).not.toHaveBeenCalled();
  vi.stubEnv(
    "KUEBIKO_SCHEDULES",
    JSON.stringify({ Coach: "example-coach/intro" }),
  );
  await review();
  vi.stubEnv("KUEBIKO_SCHEDULES", conflict);
  expect(pendingReservationParent(read())).toBeUndefined();
  expect(await phone("yes")).not.toContain("confirmed your booking");
  expect(posts()).toHaveLength(0);
});

it("rejects invented or unavailable times and tampered agent text", async () => {
  for (const text of [
    "please book a visit",
    "yes",
    "book at 10 am",
    "tomorrow",
    "tomorrow at 11am",
    "book tomorrow 10am or 1pm",
    "Monday 10am EST",
    "today 10 AM",
    "confirm reservation 123abc",
  ]) {
    const answer = await previewReservation(text, inbound(text), start);
    expect(answer).not.toContain(approve);
    expect(answer).not.toContain(s.attendeeEmail);
  }
  const text = "reserve with Coach tomorrow at 10am";
  expect(await previewReservation(text, inbound("no"), start)).toContain(
    "paired phone",
  );
  expect(transport).not.toHaveBeenCalled();
  slots = [end];
  expect(await previewReservation(text, inbound(text), start)).not.toContain(
    approve,
  );
  slots = [start, "2026-12-21T18:00:00Z"];
  const weekday = "Book with Coach Monday 10am";
  expect(
    await previewReservation(weekday, inbound(weekday), start),
  ).not.toContain(approve);
  expect(posts()).toHaveLength(0);
});

it("does not count a different meeting service as a confirmed Google Meet", async () => {
  remote.locations = [{ type: "integration", integration: "google-meet" }];
  await phone("reserve with Coach");
  const message = await phone("reserve option 1");
  expect(message).toContain("Google Meet");
  const confirm = legacyCode();
  result.location = "https://meet.google.com.example.test/abc-defg-hij";
  expect(await phone(confirm)).toContain("can’t verify");
  expect(posts()).toHaveLength(1);
});

it("claims before submission and never retries after a lost response or replay", async () => {
  const confirm = await review();
  const ctx = inbound(confirm);
  let claimed = false;
  transport
    .mockResolvedValueOnce(success({ "2026-12-14": [start] }))
    .mockResolvedValueOnce(success([event]))
    .mockImplementationOnce(async () => {
      claimed = JSON.stringify(read()).includes('"claims":[{');
      throw Error("transport lost after submit");
    });
  const responses = await Promise.all([
    handle(confirm, ctx),
    handle(confirm, ctx),
  ]);
  expect(claimed).toBe(true);
  expect(responses.join(" ")).toContain("won’t retry");
  expect(responses.join(" ")).not.toContain("transport lost");
  await phone(confirm);
  const next = await phone("reserve with Coach");
  expect(next).not.toContain(choose);
  expect(posts()).toHaveLength(1);
});

it.each([
  { status: "pending" },
  { uid: "" },
  { price: 1 },
  { start: end },
  { paymentRequired: true },
  { end: start },
  { eventType: { id: 12, slug: "other" } },
  { hosts: [] },
  { attendees: [{ ...attendee, email: "other@example.test" }] },
  { location: "https://other.test" },
  { guests: ["extra@example.test"] },
])("never claims a mismatched receipt %j succeeded", async (change) => {
  const confirm = await review();
  Object.assign(result, change);
  const answer = await phone(confirm);
  expect(answer).toContain("can’t verify");
  expect(answer).not.toContain("example-ref");
  await phone(confirm);
  expect(posts()).toHaveLength(1);
});
