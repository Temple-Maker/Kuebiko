import { createHash } from "node:crypto";
import { beforeEach, expect, it, vi } from "vitest";
import { config } from "../lib/config";
import type { DB, Message } from "../lib/store";
import { verifyReminder } from "../scripts/verify-reminder";

const projectId = "test-project";
const pin = { spaceId: "chat", senderId: "agent", personId: "parent" };
const start = Date.parse("2026-12-13T20:00:00Z");
const at = (ms: number) => new Date(start + ms).toISOString();
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

beforeEach(() => {
  const saved = config.photon;
  config.photon = {
    projectId,
    mock: false,
    spaceId: "",
    apiKey: "",
    webhookSecret: "",
  };
  vi.stubEnv("PHOTON_SENDER_ID", "");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start + 2 * 86_400_000);
  const network = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", network);
  return () => {
    config.photon = saved;
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    expect(network).not.toHaveBeenCalled();
  };
});

function fixture(
  delay = "1 minute",
  ms = 60_000,
  label = "Dec 13, 2026, 12:01:00 PM PST",
) {
  const text = "water the plants!";
  const request: Message = {
    id: "incoming",
    direction: "in",
    channel: "photon",
    at: at(3_000),
    text: "Please remind  me in " + delay + " to " + text,
    photonOrigin: { ...pin, projectId, sentAt: at(0) },
  };
  const item = {
    owner: hash(
      JSON.stringify([
        projectId,
        pin.spaceId,
        pin.personId,
        pin.senderId,
        false,
      ]),
    ),
    source: hash(request.id),
    text,
    createdAt: start + 3_100,
    due: start + ms,
    status: "accepted",
  };
  const ack: Message = {
    id: "reply-hook",
    replyTo: request.id,
    direction: "out",
    channel: "photon",
    at: at(3_200),
    text: "Reminder 2 set for " + label + ". " + text,
    providerId: "ack",
    mocked: false,
  };
  const send: Message = {
    id: "reminder_" + item.source,
    direction: "out",
    channel: "photon",
    at: at(ms),
    text: "Reminder · " + text,
    providerId: "timed",
    mocked: false,
  };
  const db = {
    photonSpace: { ...pin },
    messages: [request, ack, send],
    personal: {
      reminders: [
        { ...item, status: "canceled", source: hash("previous") },
        item,
      ],
    },
    scenarios: {},
    families: {},
    deliveries: [],
    users: [],
    sites: [],
    runs: [],
    approvals: [],
    lessons: [],
  } satisfies DB & { personal: { reminders: (typeof item)[] } };
  const remote = (m: Message, time: number) => ({
    id: m.providerId ?? m.id,
    projectId,
    platform: "imessage",
    createdAt: at(time),
    space: { kind: "direct", id: pin.spaceId },
    content: { type: "text", text: m.text },
    status: "delivered",
    sentBy: { id: pin.senderId, kind: "agent" },
    timestamps: { deliveredAt: at(time + 500), dispatchedAt: at(time + 50) },
  });
  const input = {
    ...remote(request, 0),
    status: "received",
    timestamps: undefined,
    sentBy: { id: pin.personId, kind: "human" },
    receivedBy: { id: pin.senderId },
  };
  const reply = remote(ack, 3_300),
    timed = remote(send, ms + 100);
  const items = [timed, reply, input];
  const list = vi.fn().mockResolvedValue({ items });
  const check = () => verifyReminder(() => db, list);
  return {
    check,
    list,
    db,
    item,
    request,
    ack,
    send,
    input,
    reply,
    timed,
    items,
  };
}

it("checks the exact pairing and deadline through an empty history page without mutating state", async () => {
  const { check, list, db, input, reply, timed } = fixture();
  const before = structuredClone(db);
  list
    .mockResolvedValueOnce({ items: [timed], nextPageToken: "first" })
    .mockResolvedValueOnce({ items: [], nextPageToken: "second" })
    .mockResolvedValueOnce({ items: [reply, input] });
  expect(await check()).toBe("verified");
  expect(db).toEqual(before);
  expect(list).toHaveBeenCalledTimes(3);
  expect(list).toHaveBeenLastCalledWith({
    spaceId: pin.spaceId,
    perspectiveUserId: pin.senderId,
    order: "desc",
    includeDeleted: true,
    pageSize: 100,
    pageToken: "second",
  });
});

it("uses the original phone time and fixed hour and day durations", async () => {
  expect(
    await fixture("2 hours", 7_200_000, "Dec 13, 2026, 2:00:00 PM PST").check(),
  ).toBe("verified");
  expect(
    await fixture("1 day", 86_400_000, "Dec 14, 2026, 12:00:00 PM PST").check(),
  ).toBe("verified");
});

it.each(["scheduled", "canceled", "unconfirmed"])(
  "keeps the newest %s result",
  async (status) => {
    const f = fixture();
    f.db.personal.reminders[0].status = "accepted";
    f.item.status = status;
    expect(await f.check()).toBe(status);
    expect(f.list).not.toHaveBeenCalled();
  },
);

type Fixture = ReturnType<typeof fixture>;
const localFailures: [string, (f: Fixture) => void][] = [
  [
    "mock mode",
    () => {
      config.photon.mock = true;
    },
  ],
  [
    "changed line",
    () => {
      vi.stubEnv("PHOTON_SENDER_ID", "other");
    },
  ],
  [
    "changed owner",
    (f) => {
      f.item.owner = "other";
    },
  ],
  [
    "changed source",
    (f) => {
      f.item.source = hash(f.request.text);
    },
  ],
  [
    "missing signed origin",
    (f) => {
      delete f.request.photonOrigin;
    },
  ],
  [
    "swapped origin",
    (f) => {
      f.request.photonOrigin!.personId = "other";
    },
  ],
  [
    "replayed source",
    (f) => {
      f.db.personal.reminders[0].source = f.item.source;
    },
  ],
  [
    "newer request without a record",
    (f) => {
      f.db.messages.push({ ...f.request, id: "next" });
    },
  ],
  [
    "wrong request",
    (f) => {
      f.request.text = "My reminders";
    },
  ],
  [
    "altered title",
    (f) => {
      f.request.text += "?";
    },
  ],
  [
    "deadline from host clock",
    (f) => {
      f.item.due += 3_000;
    },
  ],
  [
    "stored before receipt",
    (f) => {
      f.item.createdAt -= 101;
    },
  ],
  [
    "wrong acknowledgment number",
    (f) => {
      f.ack.text = f.ack.text.replace("Reminder 2", "Reminder 1");
    },
  ],
  [
    "mislinked acknowledgment",
    (f) => {
      f.ack.replyTo = "previous";
    },
  ],
  [
    "two acknowledgments",
    (f) => {
      f.db.messages.push({ ...f.ack, id: "again" });
    },
  ],
  [
    "wrong timed key",
    (f) => {
      f.send.id = "another";
    },
  ],
  [
    "wrong timed body",
    (f) => {
      f.send.text += "!";
    },
  ],
  [
    "failed attempt",
    (f) => {
      f.send.failed = true;
    },
  ],
  [
    "mocked acknowledgment",
    (f) => {
      f.ack.mocked = true;
    },
  ],
  [
    "reused provider ID",
    (f) => {
      f.send.providerId = f.ack.providerId;
    },
  ],
  [
    "missing acceptance",
    (f) => {
      delete f.send.providerId;
    },
  ],
  [
    "early send",
    (f) => {
      f.send.at = at(59_999);
    },
  ],
  [
    "duplicate local key",
    (f) => {
      f.db.messages.push({ ...f.send, failed: true });
    },
  ],
  [
    "extra copy under another key",
    (f) => {
      f.db.messages.push({ ...f.send, id: "duplicate", providerId: "extra" });
    },
  ],
];
it.each(localFailures)(
  "rejects %s before contacting Photon",
  async (_, alter) => {
    const f = fixture();
    alter(f);
    expect(await f.check()).not.toBe("verified");
    expect(f.list).not.toHaveBeenCalled();
  },
);

const providerFailures: [string, (f: Fixture) => void][] = [
  [
    "different person",
    (f) => {
      f.input.sentBy.id = "other";
    },
  ],
  [
    "different recipient",
    (f) => {
      f.input.receivedBy.id = "other";
    },
  ],
  [
    "different project",
    (f) => {
      f.reply.projectId = "other";
    },
  ],
  [
    "different space",
    (f) => {
      f.timed.space.id = "other";
    },
  ],
  [
    "group",
    (f) => {
      f.input.space.kind = "group";
    },
  ],
  [
    "wrong sender",
    (f) => {
      f.timed.sentBy.id = "other";
    },
  ],
  [
    "different command",
    (f) => {
      f.input.content.text += ".";
    },
  ],
  [
    "different source timestamp",
    (f) => {
      f.input.createdAt = at(1);
    },
  ],
  [
    "swapped ID",
    (f) => {
      f.reply.id = "other";
    },
  ],
  [
    "acknowledgment mismatch",
    (f) => {
      f.reply.content.text += "!";
    },
  ],
  [
    "unconfirmed acknowledgment",
    (f) => {
      f.reply.status = "accepted";
    },
  ],
  [
    "body mismatch",
    (f) => {
      f.timed.content.text += "!";
    },
  ],
  [
    "undelivered",
    (f) => {
      f.timed.status = "dispatched";
    },
  ],
  [
    "missing delivery time",
    (f) => {
      f.timed.timestamps.deliveredAt = "";
    },
  ],
  [
    "premature delivery",
    (f) => {
      f.timed.timestamps.deliveredAt = at(60_000);
    },
  ],
  [
    "early provider send",
    (f) => {
      f.timed.createdAt = at(59_999);
    },
  ],
  [
    "early dispatch",
    (f) => {
      f.timed.timestamps.dispatchedAt = at(59_999);
    },
  ],
  [
    "deleted body",
    (f) => {
      Object.assign(f.timed, { deletedAt: at(61_000) });
    },
  ],
  [
    "extra provider send",
    (f) => {
      f.items.unshift({ ...f.timed, id: "other" });
    },
  ],
  [
    "incomplete page",
    (f) => {
      f.list.mockResolvedValue({ items: [], nextPageToken: "repeated" });
    },
  ],
];
it.each(providerFailures)("rejects %s in paired history", async (_, alter) => {
  const f = fixture();
  alter(f);
  expect(await f.check()).not.toBe("verified");
  expect(f.list).toHaveBeenCalled();
});

it("does not count an identical reminder before this command or unrelated updates", async () => {
  const f = fixture();
  f.items.push({ ...f.timed, id: "older", createdAt: at(-1) });
  f.db.messages.push({
    ...f.send,
    id: "other",
    providerId: "nudge",
    text: "An unrelated nudge",
  });
  expect(await f.check()).toBe("verified");
});

it("separates an iMessage reaction in the same thread from the scheduling acknowledgment", async () => {
  const f = fixture();
  f.db.messages.push({
    ...f.ack,
    id: "reaction",
    text: "I saw your reaction. No action taken.",
    privateKind: "reaction",
    providerId: "another",
  });
  Object.assign(f.reply, { parentMessageId: f.input.id });
  expect(await f.check()).toBe("verified");
  Object.assign(f.reply, { parentMessageId: "different" });
  expect(await f.check()).toBe("provider_mismatch");
});

it("detects a newer request that only appears in provider history", async () => {
  const f = fixture();
  f.items.unshift({ ...f.input, id: "newer", createdAt: at(80_000) });
  expect(await f.check()).toBe("newer_request");
});

it("rechecks the latest request after reading the provider", async () => {
  const f = fixture();
  f.list.mockImplementationOnce(async () => {
    f.db.messages.push({ ...f.request, id: "newer" });
    return { items: f.items };
  });
  expect(await f.check()).toBe("ledger_changed");
});

it("returns a static status for private provider or ledger errors", async () => {
  const f = fixture();
  const error = Error(f.request.text + f.timed.id);
  f.list.mockRejectedValue(error);
  expect(await f.check()).toBe("check_unavailable");
  expect(
    await verifyReminder(() => {
      throw error;
    }, f.list),
  ).toBe("check_unavailable");
});

it("verifies the conversational receipt and exact reminder message", async () => {
  const f = fixture();
  const { reminderReceipt, reminderAlert } = await import(
    "../lib/personal/reminder-copy"
  );
  f.ack.text = f.reply.content.text = reminderReceipt(f.item);
  f.send.text = f.timed.content.text = reminderAlert(f.item.text);
  expect(await f.check()).toBe("verified");
});
