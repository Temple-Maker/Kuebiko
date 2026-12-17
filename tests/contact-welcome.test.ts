import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { sendContactCard, sendIntroduction } from "@/lib/adapters/contact-card";
import { config } from "@/lib/config";
import { handleInboundText } from "@/lib/inbound";
import { read, update } from "@/lib/store";

// A new shared-line assignment has no access to either paired conversation.
const owner = {
  spaceId: "owner-space",
  personId: "owner",
  senderId: "owner-agent",
};
const visitor = {
  spaceId: "visitor-space",
  personId: "visitor",
  senderId: "agent",
  line: "+12025550124",
};
const handle = "+12025550123";
const origin = { projectId: "fixture-project", platform: "imessage" };
const secret = randomBytes(32);
const list = vi.fn();
vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = { platforms: { imessage: { assignments: { list } } } };
  },
}));
vi.mock("@/lib/adapters/contact-card", () => ({
  sendContactCard: vi.fn(),
  sendIntroduction: vi.fn(),
}));
vi.mock("@/lib/inbound", () => ({ handleInboundText: vi.fn() }));

const iso = (delta = 0) => new Date(Date.now() + delta).toISOString();
function assignment(first = iso()) {
  return {
    ...origin,
    id: "visitor-assignment",
    handle,
    assignedPhoneNumber: visitor.line,
    createdAt: iso(-86400000),
    updatedAt: first,
    optIn: { state: "received", receivedAt: first },
  };
}

beforeEach(() => {
  // The service caches already-established pairs between requests.
  visitor.personId = randomUUID();
  visitor.spaceId = randomUUID();
  const saved = { dataDir: config.dataDir, photon: config.photon };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "contact-welcome-"));
  const network = vi.fn().mockRejectedValue(Error("Unexpected network"));
  let readyCount = 0;
  vi.resetAllMocks();
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("KUEBIKO_WELCOME", "1");
  vi.stubEnv("FAMILY_OFFLINE", "0");
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("PHOTON_SENDER_ID", owner.senderId);
  vi.stubEnv("FLORENCE_TEST_HANDLE", "+12025550125");
  vi.stubEnv("FLORENCE_TEST_LINE", "+12025550126");
  vi.stubEnv("FLORENCE_TEST_SINCE", String(Date.now() - 60000));
  vi.stubEnv("FLORENCE_TEST_SOCKET", path.join(dir, "unused.sock"));
  config.dataDir = dir;
  config.photon = {
    projectId: origin.projectId,
    mock: false,
    apiKey: "offline",
    spaceId: owner.spaceId,
    webhookSecret: "whsec_" + secret.toString("base64"),
  };
  update((db) => {
    db.photonSpace = owner;
  });
  list.mockResolvedValue({ assignments: [assignment()] });
  vi.mocked(sendIntroduction).mockImplementation(
    async (_target, _key, _text, ready) => {
      if (ready()) readyCount++;
      return "accepted";
    },
  );
  vi.mocked(sendContactCard).mockImplementation(
    async (_target, _key, ready) => {
      if (ready()) readyCount++;
      return "accepted";
    },
  );
  return () => {
    const db = read();
    Object.assign(config, saved);
    fs.rmSync(dir, { recursive: true, force: true });
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    expect(db.photonSpace).toEqual(owner);
    expect(db.messages).toEqual([]);
    expect(network).not.toHaveBeenCalled();
    expect(handleInboundText).not.toHaveBeenCalled();
    expect(readyCount).toBe(
      vi.mocked(sendIntroduction).mock.calls.length +
        vi.mocked(sendContactCard).mock.calls.length,
    );
  };
});

function message(text = "Hi") {
  const { senderId, personId, line, spaceId } = visitor;
  return {
    ...origin,
    id: randomUUID(),
    status: "received",
    deletedAt: null,
    createdAt: iso(),
    timestamps: { receivedAt: iso() },
    parentMessageId: null as string | null,
    sentBy: { ...origin, id: personId, kind: "human", handle },
    receivedBy: { ...origin, id: senderId, kind: "agent", handle: line },
    space: {
      ...origin,
      id: spaceId,
      kind: "direct",
      participantIds: [personId, senderId],
    },
    content: { type: "text", format: "plain", text },
  };
}

async function deliver(
  object: ReturnType<typeof message>,
  id = randomUUID(),
  tamper = false,
) {
  const raw = JSON.stringify({
    type: "message.received",
    data: { projectId: origin.projectId, object },
  });
  const at = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret)
    .update([id, at, raw].join("."))
    .digest("base64");
  const response = await POST(
    new Request("https://example.org/api/photon/webhook", {
      method: "POST",
      body: tamper ? raw + " " : raw,
      headers: {
        "webhook-id": id,
        "webhook-timestamp": at,
        "webhook-signature": "v1," + signature,
      },
    }),
  );
  if (tamper) expect(response.status).toBe(401);
  else expect(response.ok).toBe(true);
}

it("introduces Florence once on the visitor's own line across concurrent and later deliveries", async () => {
  const first = message(),
    id = randomUUID();
  // The opt-in time matches receipt, even if Photon recorded the object later.
  vi.advanceTimersByTime(3000);
  first.createdAt = iso();
  await Promise.all([deliver(first, id), deliver(first, id), deliver(first)]);
  await deliver(first);
  await deliver({ ...first, id: randomUUID() });
  vi.advanceTimersByTime(15000);
  await deliver(message("Hello again"));
  expect(sendIntroduction).toHaveBeenCalledExactlyOnceWith(
    visitor,
    expect.any(String),
    expect.stringContaining("Florence"),
    expect.any(Function),
  );
  expect(sendContactCard).toHaveBeenCalledExactlyOnceWith(
    visitor,
    expect.any(String),
    expect.any(Function),
  );
  expect(sendIntroduction).toHaveBeenCalledBefore(vi.mocked(sendContactCard));
  expect(vi.mocked(sendIntroduction).mock.calls[0][1]).not.toEqual(
    vi.mocked(sendContactCard).mock.calls[0][1],
  );
});

it("sends just one card for a returning person's explicit request", async () => {
  list.mockResolvedValue({ assignments: [assignment(iso(-3600000))] });
  await deliver(message());
  expect(sendContactCard).not.toHaveBeenCalled();
  const request = message("Send me your contact card");
  await deliver(request);
  await deliver(request);
  expect(sendIntroduction).not.toHaveBeenCalled();
  expect(sendContactCard).toHaveBeenCalledExactlyOnceWith(
    visitor,
    expect.any(String),
    expect.any(Function),
  );
});

it("rejects a changed body before looking up any assignment", async () => {
  await deliver(message(), randomUUID(), true);
  expect(list).not.toHaveBeenCalled();
  expect(sendIntroduction).not.toHaveBeenCalled();
  expect(sendContactCard).not.toHaveBeenCalled();
});

it.each([
  "reply",
  "group",
  "wrong line",
  "wrong handle",
  "stale",
  "stale receipt",
  "unassigned",
  "released",
  "pending",
  "disabled",
])("does not introduce Florence or share a card for %s", async (kind) => {
  const m = message(),
    a = assignment();
  if (kind === "reply") m.parentMessageId = "unrelated";
  if (kind === "group") m.space.kind = "group";
  if (kind === "wrong line") m.receivedBy.handle = "+12025550127";
  if (kind === "wrong handle") m.sentBy.handle = "+12025550128";
  if (kind === "stale") m.createdAt = iso(-301000);
  if (kind === "stale receipt")
    m.timestamps.receivedAt = a.optIn.receivedAt = iso(-301000);
  if (kind === "released") Object.assign(a, { releasedAt: iso() });
  if (kind === "pending") Object.assign(a, { optIn: { state: "pending" } });
  if (kind === "disabled") vi.stubEnv("KUEBIKO_WELCOME", "0");
  list.mockResolvedValue({ assignments: kind === "unassigned" ? [] : [a] });
  await deliver(m);
  expect(sendIntroduction).not.toHaveBeenCalled();
  expect(sendContactCard).not.toHaveBeenCalled();
});

it("leaves the original first task in the owner's normal pipeline", async () => {
  const { welcomeContact } = await import("@/lib/adapters/photon-welcome");
  const task = message("Remind me to feed the cat in an hour");
  task.sentBy.id = owner.personId;
  task.receivedBy.id = owner.senderId;
  task.space.id = owner.spaceId;
  task.space.participantIds = [owner.personId, owner.senderId];
  const payload = {
    type: "message.received",
    data: { projectId: origin.projectId, object: task },
  };
  expect(await welcomeContact(payload, randomUUID())).toBe(false);
  expect(sendIntroduction).toHaveBeenCalledTimes(1);
  expect(sendContactCard).toHaveBeenCalledTimes(1);
  expect(await welcomeContact(payload, randomUUID())).toBe(false);
  expect(sendContactCard).toHaveBeenCalledTimes(1);
});

it("handles a tester greeting once and returns the same line's card on request", async () => {
  vi.stubEnv("FLORENCE_TEST_HANDLE", handle);
  vi.stubEnv("FLORENCE_TEST_LINE", visitor.line);
  const hi = message("Hi Florence!");
  await deliver(hi);
  await deliver(hi);
  vi.advanceTimersByTime(5000);
  await deliver(message("Can I get your contact card?"));
  expect(sendIntroduction).toHaveBeenCalledExactlyOnceWith(
    visitor,
    expect.any(String),
    expect.stringContaining("fictional family"),
    expect.any(Function),
  );
  expect(sendContactCard).toHaveBeenCalledTimes(2);
  expect(
    vi.mocked(sendContactCard).mock.calls.map(([who]) => who.line),
  ).toEqual([visitor.line, visitor.line]);
});

it("never gives a new assignment access to the owner's tasks", async () => {
  await deliver(message("Show my reminders"));
  expect(sendIntroduction).toHaveBeenCalledTimes(1);
  expect(sendContactCard).toHaveBeenCalledTimes(1);
});

it("does not welcome an opt-out, offline fixture or conflicting recipient", async () => {
  await deliver(message("STOP"));
  await deliver({
    ...message(),
    addressedTo: { ...message().receivedBy, id: owner.senderId },
  } as ReturnType<typeof message>);
  vi.stubEnv("FAMILY_OFFLINE", "1");
  await deliver(message());
  expect(sendIntroduction).not.toHaveBeenCalled();
  expect(list).not.toHaveBeenCalled();
});
