import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { recordPhotonInbound } from "@/lib/adapters/photon";
import { receiveMedia } from "@/lib/adapters/photon-media";
import { markPhotonRead } from "@/lib/adapters/photon-read";
import { readReceiptTarget } from "@/lib/adapters/photon-rich";
import { config } from "@/lib/config";
import { read, update, type Message } from "@/lib/store";

const network = vi.fn<typeof fetch>();
const projectId = "sample-project";
const pin = { spaceId: "sample-direct", personId: "person", senderId: "line" };
const now = Date.parse("2026-12-13T20:00:00Z");
const at = (ms = 0) => new Date(now + ms).toISOString();
const messageId = "sample-inbound";
const text = "What is on my calendar?";
const endpoint =
  "https://api.photon.codes/v1/projects/sample-project/spaces/sample-direct/read?actorId=line";
const mark = () => markPhotonRead(messageId);
const claims = () => path.join(config.dataDir, "photon-reads");

// The signature is the webhook's responsibility. Use its real admission
// function for text and masked locations, with an isolated synthetic ledger.
function envelope(
  body = text,
  id = messageId,
  kind = "direct",
  createdAt = at(-1000),
) {
  return {
    type: "message.received",
    data: {
      projectId,
      object: {
        id,
        createdAt,
        platform: "imessage",
        space: {
          id: pin.spaceId,
          kind,
          participantIds: [pin.personId, pin.senderId],
        },
        sentBy: { id: pin.personId, kind: "human" },
        receivedBy: { id: pin.senderId },
        content: { type: "text", text: body },
      },
    },
  };
}
const record = (...args: Parameters<typeof envelope>) =>
  recordPhotonInbound(envelope(...args));
const change = (fields: Partial<Message>) =>
  update((db) => {
    Object.assign(db.messages[0], fields);
  });

beforeEach(() => {
  const saved = { dataDir: config.dataDir, photon: config.photon };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-reads-test-"));
  config.dataDir = dir;
  config.photon = {
    projectId,
    spaceId: pin.spaceId,
    mock: false,
    apiKey: "fixture",
    webhookSecret: "fixture",
  };
  vi.stubEnv("KUEBIKO_READ_RECEIPTS", undefined);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("FAMILY_OFFLINE", "0");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  update((db) => {
    db.photonSpace = { ...pin };
  });
  vi.stubGlobal("fetch", network);
  network.mockImplementation(async () => new Response(null, { status: 202 }));
  return () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    network.mockReset();
    Object.assign(config, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  };
});

it.each([202, 204])(
  "marks only the pinned space through the installed SDK, once (HTTP %i)",
  async (status) => {
    expect(record()).toBe(text);
    const before = read();
    const key =
      "read-" +
      createHash("sha256")
        .update(JSON.stringify([projectId, messageId]))
        .digest("hex");
    let recorded = false;
    network.mockImplementationOnce(async () => {
      recorded = fs.existsSync(path.join(claims(), key));
      return new Response(null, { status });
    });
    await Promise.all([mark(), mark(), mark()]);
    await mark();
    expect(network).toHaveBeenCalledTimes(1);
    expect(recorded).toBe(true);
    expect(fs.readFileSync(path.join(claims(), key), "utf8")).toBe("");
    expect(read()).toEqual(before);
    const req = new Request(...network.mock.calls[0]);
    expect(req.method).toBe("POST");
    expect(req.url).toBe(endpoint);
    expect(req.body).toBeNull();
    expect(req.headers.get("Idempotency-Key")).toBe(key);
    expect(req.headers.get("Photon-Version")).toBe("2026-07-01");
    expect(req.headers.get("Authorization")).toBe("Bearer fixture");
    expect(req.redirect).toBe("error");
    expect(req.credentials).toBe("omit");
    expect(req.cache).toBe("no-store");
  },
);

it("supports a masked location and a claimed attachment without sending either content", async () => {
  vi.stubEnv("KUEBIKO_READ_RECEIPTS", "1");
  vi.stubEnv("KUEBIKO_MEDIA", "0");
  const event = envelope("my location is 0.01, 0.02");
  recordPhotonInbound(event);
  expect(read().messages[0].privateKind).toBe("location");
  expect(readReceiptTarget(event)).toBe(messageId);
  await mark();
  const object = {
    ...event.data.object,
    id: "attachment",
    content: { type: "attachment", attachmentId: "file" },
  };
  const incoming = { type: event.type, data: { projectId, object } };
  const attempts: Promise<void>[] = [];
  const seen = (id: string) => {
    attempts.push(markPhotonRead(id));
  };
  await receiveMedia(incoming, seen);
  await receiveMedia(incoming, seen);
  expect(attempts).toHaveLength(1);
  await Promise.all(attempts);
  expect(network).toHaveBeenCalledTimes(2);
  const requests = network.mock.calls.map((args) => new Request(...args));
  for (const req of requests) {
    expect(req.url).toBe(endpoint);
    expect(req.body).toBeNull();
  }
  expect(
    new Set(requests.map((req) => req.headers.get("Idempotency-Key"))).size,
  ).toBe(2);
});

it("cannot mark a group event, an unknown ID, or an unverified pairing record", async () => {
  expect(record(text, messageId, "group")).toBeUndefined();
  await mark();
  record();
  await markPhotonRead("unknown");
  change({ photonOrigin: undefined, text: "Test phone paired" });
  await mark();
  expect(network).not.toHaveBeenCalled();
  expect(fs.existsSync(claims())).toBe(false);
});

it.each([
  ["opt out", () => vi.stubEnv("KUEBIKO_READ_RECEIPTS", "0")],
  ["offline", () => vi.stubEnv("FAMILY_OFFLINE", "1")],
  ["mock", () => (config.photon.mock = true)],
  ["no key", () => (config.photon.apiKey = "")],
  ["no signature secret", () => (config.photon.webhookSecret = "")],
  ["unpaired", () => update((db) => delete db.photonSpace)],
  [
    "another person",
    () => update((db) => (db.photonSpace!.personId = "other")),
  ],
  ["another space", () => update((db) => (db.photonSpace!.spaceId = "other"))],
  ["another project", () => (config.photon.projectId = "other")],
  ["another line", () => vi.stubEnv("PHOTON_SENDER_ID", "other")],
  ["no origin", () => change({ photonOrigin: undefined })],
  [
    "invalid timestamp",
    () => update((db) => (db.messages[0].photonOrigin!.sentAt = "invalid")),
  ],
  [
    "future",
    () => update((db) => (db.messages[0].photonOrigin!.sentAt = at(1000))),
  ],
  ["expired", () => vi.setSystemTime(now + 299000)],
  ["future local", () => change({ at: at(1) })],
  ["before signed", () => change({ at: at(-1001) })],
  ["duplicated", () => update((db) => db.messages.push(db.messages[0]))],
  [
    "provider ID collision",
    () =>
      update((db) =>
        db.messages.push({
          ...db.messages[0],
          direction: "out",
          id: "out",
          providerId: messageId,
        }),
      ),
  ],
  ["failed", () => change({ failed: true })],
  ["synthetic", () => change({ mocked: true })],
  ["outbound", () => change({ direction: "out" })],
  ["other channel", () => change({ channel: "console" })],
  ["reaction", () => change({ privateKind: "reaction" })],
  ["tapback", () => change({ reactionTo: "parent" })],
  ["artifact", () => change({ privateKind: "artifact" })],
  ["raw location", () => change({ privateKind: "location" })],
  ["unmarked media", () => change({ privateKind: "media" })],
  ["empty text", () => change({ text: "" })],
  ["newer incoming", () => record("next", "next")],
] satisfies [string, () => void][])(
  "ignores %s without claiming or calling Photon",
  async (_, mutate) => {
    record();
    mutate();
    await mark();
    expect(network).not.toHaveBeenCalled();
    expect(fs.existsSync(claims())).toBe(false);
  },
);

it("skips delayed out-of-order messages even when they arrive last", async () => {
  record("newer", "newer", "direct", at(-500));
  record();
  await mark();
  await markPhotonRead("newer");
  expect(network).not.toHaveBeenCalled();
});

it.each(["unpair", "new message", "opt out", "stale", "altered"])(
  "rechecks at actual dispatch after %s",
  async (reason) => {
    record();
    const pending = mark();
    if (reason === "unpair") update((db) => delete db.photonSpace);
    if (reason === "new message") record("later", "later");
    if (reason === "opt out") vi.stubEnv("KUEBIKO_READ_RECEIPTS", "0");
    if (reason === "stale") vi.setSystemTime(now + 300000);
    if (reason === "altered") change({ text: "another question" });
    await pending;
    expect(network).not.toHaveBeenCalled();
  },
);

it.each([307, 422, 429, 503])(
  "does not retry or follow HTTP %i",
  async (status) => {
    record();
    network.mockResolvedValueOnce(
      new Response(null, {
        status,
        headers: { location: "https://other.invalid" },
      }),
    );
    await expect(mark()).resolves.toBeUndefined();
    await mark();
    expect(network).toHaveBeenCalledTimes(1);
  },
);

it("bounds the attempt to 1.5 seconds and consumes timeouts silently", async () => {
  record();
  const deadline = new AbortController();
  const timer = vi
    .spyOn(AbortSignal, "timeout")
    .mockReturnValue(deadline.signal);
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  let aborted = false;
  network.mockImplementationOnce(
    (input, init) =>
      new Promise((_, reject) => {
        const { signal } = new Request(input, init);
        signal.addEventListener(
          "abort",
          () => {
            aborted = true;
            reject(signal.reason);
          },
          { once: true },
        );
        deadline.abort(new DOMException("transport issue", "TimeoutError"));
      }),
  );
  await expect(mark()).resolves.toBeUndefined();
  await mark();
  expect(aborted).toBe(true);
  expect(network).toHaveBeenCalledTimes(1);
  expect(timer).toHaveBeenCalledWith(1500);
  expect(log).not.toHaveBeenCalled();
});
