import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { sendPhoton } from "@/lib/adapters/photon";
import { handleReaction } from "@/lib/adapters/reaction-handler";
import { acceptTapback } from "@/lib/adapters/tapback";
import { pollTapbacks } from "@/lib/adapters/tapback-poll";
import { phoneQuestion } from "@/lib/autonomy/preflight";
import { config } from "@/lib/config";
import * as availability from "@/lib/personal/availability";
import * as reservation from "@/lib/personal/reservation";
import { read, update, type Message } from "@/lib/store";

const { Photon, listMessages } = vi.hoisted(() => {
  const listMessages =
    vi.fn<
      (input: unknown, options?: unknown) => Promise<{ items: unknown[] }>
    >();
  const Photon = vi.fn(function () {
    return { projects: { listMessages } };
  });
  return { Photon, listMessages };
});
vi.mock("@photon-ai/api", () => ({ Photon }));
vi.mock("@/lib/adapters/photon", () => ({ sendPhoton: vi.fn() }));
vi.mock("@/lib/autonomy/jobs", () => ({ startApprovedCallback: vi.fn() }));
vi.mock("@/lib/adapters/notify", () => ({ notify: vi.fn() }));

const pin = {
  senderId: "pilot-line",
  personId: "pilot-human",
  spaceId: "pilot-space",
};
const projectId = "pilot-project";
const providerId = "outbound-provider-id";
const at = (delta = 0) => new Date(Date.now() + delta).toISOString();
const handle = vi.fn(async (_event: unknown) => {});
let clock = Date.parse("2026-12-13T20:00:00Z");

beforeEach(() => {
  const { dataDir, photon } = config;
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-tap-poll-"));
  const network = vi.fn<typeof fetch>().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.stubEnv("DATA_DIR", temp);
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("PHOTON_MOCK", "0");
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_CAL_EVENT", undefined);
  vi.stubEnv("CAL_API_KEY", undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  // Keep successive tests independent of the module's minimum poll interval.
  clock += 86_400_000;
  vi.setSystemTime(clock);
  config.dataDir = temp;
  config.photon = {
    mock: false,
    apiKey: randomUUID(),
    webhookSecret: randomUUID(),
    projectId,
    spaceId: pin.spaceId,
  };
  update((db) => {
    db.photonSpace = pin;
  });
  Photon.mockClear();
  handle.mockClear();
  listMessages.mockReset().mockResolvedValue({ items: [] });
  return () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, photon });
    fs.rmSync(temp, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

function prompt(kind = "phone", changes: Partial<Message> = {}) {
  update((db) => {
    const row: Message = {
      id: "local-" + kind,
      providerId,
      channel: "photon",
      direction: "out",
      at: at(-10_000),
      mocked: false,
      text: phoneQuestion,
    };
    if (kind === "phone")
      row.phoneOffer = { host: "office.example", number: "(415) 555-0123" };
    if (kind === "callback")
      Object.assign(row, { callbackOffer: { expiresAt: Date.now() + 60_000 } });
    if (kind === "approval") {
      row.notification = { runId: "run", purpose: "approval" };
      db.runs.push({
        id: "run",
        userId: "me",
        status: "waiting_approval",
        choreId: "dispute",
        steps: [],
        startedAt: at(-30_000),
      });
      db.approvals.push({
        id: "approval",
        runId: "run",
        action: "dispute",
        allowLike: true,
        amountUsd: 0,
        payee: "Synthetic Office",
        reason: "fixture",
        status: "pending",
        createdAt: at(-20_000),
        expiresAt: at(60_000),
      });
    }
    db.messages.push(Object.assign(row, changes));
  });
}

function like() {
  return {
    id: randomUUID(),
    parentMessageId: providerId,
    projectId,
    status: "received",
    platform: "imessage",
    deletedAt: null,
    createdAt: at(-1000),
    timestamps: { receivedAt: at(-1000) },
    sentBy: { kind: "human", id: pin.personId },
    receivedBy: { kind: "agent", id: pin.senderId },
    space: {
      kind: "direct",
      id: pin.spaceId,
      participantIds: [pin.senderId, pin.personId],
    },
    content: { type: "reaction", kind: "native", reaction: "like" },
  };
}

it.each(["phone", "approval", "callback"])(
  "reads only the paired space for an open %s prompt and forwards the matching like",
  async (kind) => {
    prompt(kind);
    const tap = like();
    listMessages.mockResolvedValue({ items: [tap] });
    await pollTapbacks(handle);
    expect(Photon).toHaveBeenCalledWith(
      expect.objectContaining({ retry: false, telemetry: false }),
    );
    expect(listMessages).toHaveBeenCalledTimes(1);
    expect(listMessages.mock.calls[0][0]).toEqual({
      path: { id: projectId },
      query: {
        perspectiveUserId: pin.senderId,
        spaceId: pin.spaceId,
        pageSize: 35,
      },
    });
    expect(handle).toHaveBeenCalledTimes(1);
    expect(handle).toHaveBeenCalledWith({
      type: "message.received",
      data: { projectId, object: tap },
    });
  },
);

it.each([
  "disabled",
  "mock",
  "no key",
  "no signing secret",
  "no project",
  "no pin",
  "wrong line",
  "wrong space",
  "no pending prompt",
])("does not poll with %s", async (reason) => {
  if (reason !== "no pending prompt") prompt();
  if (reason === "disabled") vi.stubEnv("KUEBIKO_RICH_MESSAGES", "0");
  if (reason === "mock") config.photon.mock = true;
  if (reason === "no key") config.photon.apiKey = "";
  if (reason === "no signing secret") config.photon.webhookSecret = "";
  if (reason === "no project") config.photon.projectId = "";
  if (reason === "no pin")
    update((db) => {
      delete db.photonSpace;
    });
  if (reason === "wrong line") vi.stubEnv("PHOTON_SENDER_ID", "other");
  if (reason === "wrong space") config.photon.spaceId = "other";
  await pollTapbacks(handle);
  expect(listMessages).not.toHaveBeenCalled();
  expect(handle).not.toHaveBeenCalled();
});

it.each([
  { mocked: true },
  { failed: true },
  { direction: "in" },
  { channel: "console" },
  { providerId: undefined },
  { providerId: "local-phone" },
  { providerId: " " },
  { notification: { purpose: "approval", runId: "unrelated" } },
  { phoneOffer: undefined },
] satisfies Partial<Message>[])(
  "skips an ineligible outbound prompt %o",
  async (changes) => {
    prompt("phone", changes);
    await pollTapbacks(handle);
    expect(listMessages).not.toHaveBeenCalled();
  },
);

it.each([
  ["phone", "answered"],
  ["phone", "expired"],
  ["approval", "paid"],
  ["approval", "text only"],
  ["approval", "expired"],
  ["approval", "used"],
  ["approval", "denied"],
  ["approval", "different run"],
  ["callback", "closed"],
  ["callback", "expired"],
  ["callback", "invalid expiry"],
])("skips a %s prompt that is %s", async (kind, reason) => {
  prompt(kind);
  update((db) => {
    const row = db.messages[0];
    if (kind === "phone") {
      if (reason === "answered") row.phoneOffer!.answeredAt = at();
      else row.at = at(-3_600_000);
    }
    if (kind === "approval") {
      const item = db.approvals[0];
      if (reason === "paid") item.amountUsd = 1;
      if (reason === "text only") delete item.allowLike;
      if (reason === "expired") item.expiresAt = at();
      if (reason === "used") item.used = true;
      if (reason === "denied") item.status = "denied";
      if (reason === "different run") item.runId = "other";
    }
    if (kind === "callback")
      Object.assign(row, {
        callbackOffer: {
          expiresAt:
            reason === "expired"
              ? Date.now()
              : reason === "invalid expiry"
                ? String(Date.now() + 60_000)
                : Date.now() + 60_000,
          closedAt: reason === "closed" ? Date.now() : undefined,
        },
      });
  });
  await pollTapbacks(handle);
  expect(listMessages).not.toHaveBeenCalled();
});

it("ignores unrelated, deleted, stale, or misdirected messages in the same page", async () => {
  prompt();
  const tap = like();
  const invalid = [
    { parentMessageId: "local-phone" },
    { parentMessageId: "other" },
    { projectId: "other" },
    { receivedBy: { ...tap.receivedBy, projectId: "other" } },
    { receivedBy: { ...tap.receivedBy, kind: "human" } },
    { addressedTo: { id: "other" } },
    { platform: "sms" },
    { status: "delivered" },
    { deletedAt: at() },
    { createdAt: at(-310_000) },
    { createdAt: at(1) },
    { createdAt: at(-11_000), timestamps: { receivedAt: at(-11_000) } },
    { timestamps: { receivedAt: at(-310_000) } },
    { timestamps: { receivedAt: at(-11_001) } },
    { receivedBy: { id: "other" } },
    { sentBy: { ...tap.sentBy, id: "other" } },
    { sentBy: { ...tap.sentBy, kind: "agent" } },
    { space: { ...tap.space, kind: "group" } },
    { space: { ...tap.space, id: "other" } },
    { space: { ...tap.space, participantIds: [pin.senderId, "other"] } },
    { content: { type: "text", text: "👍" } },
    { content: { ...tap.content, reaction: "love" } },
    { content: { ...tap.content, kind: "emoji", reaction: "👍" } },
    { content: { ...tap.content, action: "remove" } },
    { content: { ...tap.content, text: "yes" } },
  ].map((change) => ({ ...like(), ...change }));
  listMessages.mockResolvedValue({ items: [...invalid, tap] });
  await pollTapbacks(handle);
  expect(handle).toHaveBeenCalledTimes(1);
  expect(handle).toHaveBeenCalledWith(
    expect.objectContaining({ data: { projectId, object: tap } }),
  );
});

it("strips handles and provider metadata without writing to the conversation", async () => {
  prompt();
  const before = read();
  const tap = like();
  listMessages.mockResolvedValue({
    items: [
      {
        ...tap,
        metadata: { detail: "internal" },
        sentBy: { ...tap.sentBy, handle: "private" },
        content: { ...tap.content, metadata: { unrelated: "context" } },
      },
    ],
  });
  await pollTapbacks(handle);
  expect(handle).toHaveBeenCalledExactlyOnceWith({
    type: "message.received",
    data: { projectId, object: tap },
  });
  expect(read()).toEqual(before);
});

it.each([
  "pin",
  "answer",
  "replacement",
  "question",
  "expiry",
  "configuration",
  "webhook",
])("rechecks the %s after an in-flight GET", async (change) => {
  prompt("callback");
  const tap = like();
  listMessages.mockImplementationOnce(async () => {
    update((db) => {
      const row = db.messages[0];
      if (change === "pin") db.photonSpace!.personId = "different-person";
      if (change === "answer") row.callbackOffer!.closedAt = Date.now();
      if (change === "replacement") row.id = "another-outbound";
      if (change === "question") row.text = "Changed offer";
      if (change === "expiry") vi.setSystemTime(Date.now() + 60_000);
      if (change === "configuration") vi.stubEnv("KUEBIKO_RICH_MESSAGES", "0");
      if (change === "webhook")
        db.messages.push({
          id: tap.id,
          channel: "photon",
          direction: "in",
          at: at(),
          text: "👍",
          reactionTo: providerId,
        });
    });
    return { items: [tap] };
  });
  await pollTapbacks(handle);
  expect(listMessages).toHaveBeenCalledTimes(1);
  expect(handle).not.toHaveBeenCalled();
});

it.each(["confirmed", "uncertain", "slot gone"])(
  "handles a polled like and webhook replay once for a simulated reservation (%s)",
  async (result) => {
    vi.mocked(sendPhoton).mockClear();
    const s = {
      alias: "Coach",
      username: "example-coach",
      slug: "intro",
      eventTypeId: 12,
      attendeeName: "Test Person",
      attendeeEmail: "fixture@example.test",
      free: true,
    };
    vi.stubEnv("KUEBIKO_CAL_EVENT", JSON.stringify(s));
    const start = at(22 * 3600_000);
    const get = vi.spyOn(availability, "calGet").mockResolvedValue({
      status: "success",
      data: [
        {
          id: 12,
          slug: "intro",
          bookingUrl: "https://cal.com/example-coach/intro",
          ownerId: 7,
          users: [{ id: 7, username: s.username }],
          price: 0,
          currency: "usd",
          metadata: {},
          lengthInMinutes: 30,
          locations: [{ type: "integration", integration: "cal-video" }],
          hidden: false,
          bookingRequiresAuthentication: false,
          isInstantEvent: false,
          recurrence: null,
          bookingFields: [
            { field: "name", required: true },
            { field: "email", required: true },
          ],
        },
      ],
    });
    const slots = vi
      .spyOn(availability, "calSlots")
      .mockResolvedValue([Date.parse(start)]);
    const time = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Los_Angeles",
      hour: "numeric",
    }).format(Date.parse(start));
    const text = "Please schedule Coach tomorrow at " + time;
    const ctx = {
      by: "photon",
      photonId: "booking-request",
      sentAt: at(-1000),
    };
    update((db) =>
      db.messages.push({
        channel: "photon",
        direction: "in",
        id: ctx.photonId,
        at: at(-500),
        text,
        photonOrigin: { ...pin, projectId, sentAt: ctx.sentAt },
      }),
    );
    const preview = await reservation.previewReservation(text, ctx, start);
    expect(preview).toContain("Review a real booking");
    prompt("reservation", { at: at(), text: preview, replyTo: ctx.photonId });
    expect(reservation.pendingReservationParent(read())?.providerId).toBe(
      providerId,
    );
    vi.setSystemTime(Date.now() + 2000);
    const tap = like();
    listMessages.mockResolvedValue({ items: [tap] });

    const post = vi
      .fn<typeof fetch>()
      .mockImplementation(async (input, init) => {
        if (result === "uncertain") throw Error("timeout");
        if (
          String(input) !== "https://api.cal.com/v2/bookings" ||
          init?.method !== "POST"
        )
          throw Error("unexpected");
        return Response.json({
          status: "success",
          data: {
            status: "accepted",
            uid: "test-reference",
            price: 0,
            start,
            end: new Date(Date.parse(start) + 30 * 60_000).toISOString(),
            duration: 30,
            location: "https://cal.com/video/test-reference",
            hosts: [{ id: 7, username: s.username }],
            attendees: [
              {
                name: s.attendeeName,
                email: s.attendeeEmail,
                timeZone: "America/Los_Angeles",
              },
            ],
            eventType: { id: 12, slug: "intro" },
          },
        });
      });
    vi.stubGlobal("fetch", post);
    if (result === "slot gone") slots.mockResolvedValue([]);
    // A delayed webhook and a later poll must not trigger a second booking.
    const wrapper = vi.fn(handleReaction);
    await pollTapbacks(wrapper);
    expect(wrapper).toHaveBeenCalledTimes(1);
    await handleReaction({
      type: "message.received",
      data: { projectId, object: tap },
    });
    vi.setSystemTime(Date.now() + 13000);
    await pollTapbacks(wrapper);
    expect(wrapper).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(2);
    expect(slots).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(result === "slot gone" ? 0 : 1);
    expect(sendPhoton).toHaveBeenCalledTimes(1);
    const reply = vi.mocked(sendPhoton).mock.calls[0][0];
    expect(reply).toContain(
      result === "confirmed"
        ? "confirmed"
        : result === "uncertain"
          ? "won’t retry"
          : "didn’t submit",
    );
    expect(
      read().messages.filter((row) => row.reactionTo === providerId),
    ).toHaveLength(1);
  },
);

it.each([
  "withdrawn",
  "expired",
  "other parent",
  "missing reply",
  "notification",
])("ignores a reservation preview with %s", async (change) => {
  prompt("reservation", {
    replyTo: "booking-request",
    text: "Synthetic booking preview",
  });
  update((db) => {
    const first = db.messages[0];
    if (change === "expired") first.at = at(-300_000);
    if (change === "other parent")
      db.messages.push({ ...first, id: "other", providerId: undefined });
    if (change === "missing reply") delete first.replyTo;
    if (change === "notification")
      first.notification = { purpose: "result", runId: "other" };
  });
  const current = vi
    .spyOn(reservation, "pendingReservationParent")
    .mockImplementation((db) => db.messages.at(-1));
  listMessages.mockImplementationOnce(async () => {
    if (change === "withdrawn") current.mockReturnValue(undefined);
    return { items: [like()] };
  });
  await pollTapbacks(handle);
  expect(listMessages).toHaveBeenCalledTimes(change === "withdrawn" ? 1 : 0);
  expect(handle).not.toHaveBeenCalled();
});

it("rejects ambiguous parents before a GET", async () => {
  prompt("phone");
  prompt("approval");
  await pollTapbacks(handle);
  expect(listMessages).not.toHaveBeenCalled();
});

it("keeps only one reaction per parent and rechecks subsequent prompts after each handler", async () => {
  prompt();
  prompt("callback", { providerId: "second" });
  prompt("approval", { providerId: "third" });
  const tap = like();
  const other = { ...like(), parentMessageId: "second" };
  listMessages.mockResolvedValue({
    items: [tap, tap, like(), other, { ...like(), parentMessageId: "third" }],
  });
  const process = vi.fn(async (_event: unknown) => {
    update((db) => {
      db.approvals[0].status = "denied";
    });
  });
  await pollTapbacks(process);
  expect(process.mock.calls.map(([event]) => event)).toEqual(
    [tap, other].map((object) => ({
      type: "message.received",
      data: { projectId, object },
    })),
  );
});

it("deduplicates replayed likes through the same handler used by webhooks", async () => {
  prompt();
  prompt("callback", { providerId: "still-open" });
  const tap = like();
  listMessages.mockResolvedValue({ items: [tap, tap] });
  const accepted = vi.fn();
  const processLike = async (event: unknown) => {
    const result = acceptTapback(event);
    if (result) accepted(result);
  };
  await pollTapbacks(processLike);
  vi.setSystemTime(Date.now() + 13_000);
  await pollTapbacks(processLike);
  expect(listMessages).toHaveBeenCalledTimes(2);
  expect(accepted).toHaveBeenCalledTimes(1);
  expect(
    read().messages.filter((m) => m.reactionTo === providerId),
  ).toHaveLength(1);
});

it("prevents overlapping reads even when the interval elapses while waiting", async () => {
  prompt();
  let finish!: (result: { items: unknown[] }) => void;
  listMessages.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const first = pollTapbacks(handle);
  vi.setSystemTime(Date.now() + 13_000);
  const second = pollTapbacks(handle);
  finish({ items: [] });
  await Promise.all([first, second]);
  expect(listMessages).toHaveBeenCalledTimes(1);
});

it.each(["success", "failure"])(
  "respects the 12-second minimum interval after an SDK %s",
  async (outcome) => {
    prompt();
    if (outcome === "failure") {
      listMessages.mockRejectedValueOnce(new Error("synthetic outage"));
      await pollTapbacks(handle);
    } else await pollTapbacks(handle);
    expect(listMessages).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 11_999);
    await pollTapbacks(handle);
    expect(listMessages).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 2);
    await pollTapbacks(handle);
    expect(listMessages).toHaveBeenCalledTimes(2);
    expect(handle).not.toHaveBeenCalled();
  },
);

it("does not poll for an isolated webhook-only phone number check", async () => {
  const { numberCheckQuestion } = await import("@/lib/autonomy/preflight");
  prompt("phone", { text: numberCheckQuestion });
  await pollTapbacks(handle);
  expect(listMessages).not.toHaveBeenCalled();
});
