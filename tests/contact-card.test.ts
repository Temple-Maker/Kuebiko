import { beforeEach, expect, it, vi } from "vitest";
import blossom from "../lib/adapters/blossom.json";
import { florenceCard, sendContactCard, sendIntroduction } from "../lib/adapters/contact-card";
import { config } from "../lib/config";

const target = {
  spaceId: "direct-chat",
  senderId: "agent",
  personId: "recipient",
  line: "+12025550101",
};
const projectId = "fixture";
const root = "https://api.photon.codes/v1/projects/" + projectId;
const intro = "Hi, I’m Florence! You can save this number.";
const stamp = "2026-12-17T20:00:00Z";
const upload = {
  id: "file",
  projectId,
  filename: "Florence.vcf",
  contentType: "text/vcard",
  sizeBytes: florenceCard(target.line).length,
  createdAt: stamp,
  updatedAt: stamp,
};
const identity = { projectId, platform: "imessage", details: {}, metadata: {} };
const sent = {
  id: "outbound",
  projectId,
  platform: "imessage",
  metadata: {},
  createdAt: stamp,
  updatedAt: stamp,
  deletedAt: null,
  status: "dispatched",
  timestamps: { dispatchedAt: stamp },
  space: {
    ...identity,
    id: target.spaceId,
    kind: "direct",
    participantIds: [target.senderId, target.personId],
  },
  sentBy: { ...identity, id: target.senderId, handle: target.line, kind: "agent" },
  addressedTo: { ...identity, id: target.personId, handle: "+12025550102", kind: "human" },
  content: { type: "attachment", attachmentId: upload.id },
};
const uploaded = (change = {}) => Response.json({ ...upload, ...change }, { status: 201 });
const replied = (change = {}) => Response.json({ ...sent, ...change }, { status: 202 });
const send = (ready = () => true) => sendContactCard(target, "welcome-card", ready);
const network = vi.fn<typeof fetch>();

// The live SDK serializes and validates both requests. Only its network
// boundary is replaced. This chat has a different sender from the owner.
beforeEach(() => {
  const previous = config.photon;
  config.photon = {
    apiKey: "fixture",
    projectId,
    webhookSecret: "test",
    mock: false,
    spaceId: "owner-room",
  };
  vi.stubEnv("PHOTON_SENDER_ID", "owner");
  vi.stubGlobal("fetch", network);
  network.mockReset().mockRejectedValue(Error("Unexpected call"));
  return () => {
    config.photon = previous;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  };
});

it("contains exactly one assigned line and the brand photo in a folded vCard", () => {
  const raw = florenceCard(target.line).toString();
  expect(raw.split("\r\n").every((line) => Buffer.byteLength(line) <= 75)).toBe(true);
  expect(raw.replaceAll("\r\n ", "").split("\r\n")).toEqual([
    "BEGIN:VCARD",
    "VERSION:3.0",
    "N:;Florence;;;",
    "FN:Florence",
    "TITLE:Personal assistant",
    "TEL;TYPE=CELL,PREF:" + target.line,
    "PHOTO;ENCODING=b;TYPE=JPEG:" + blossom.jpeg,
    "END:VCARD",
    "",
  ]);
  const jpg = Buffer.from(blossom.jpeg, "base64");
  expect(jpg.subarray(0, 2)).toEqual(Buffer.from([255, 216]));
  expect(jpg.subarray(-2)).toEqual(Buffer.from([255, 217]));
  expect(florenceCard("+12025550103").toString()).toBe(raw.replace(target.line, "+12025550103"));
});

it.each([
  "",
  "+10" + target.line.slice(3), // An area code cannot start with zero.
  "2025550199",
  target.line + "\r\nTEL:+12025550103",
  target.line + " ",
])("rejects malformed card line %j before any API call", async (line) => {
  expect(() => florenceCard(line)).toThrow();
  expect(await sendContactCard({ ...target, line }, "card", () => true)).toBe("unknown");
  expect(network).not.toHaveBeenCalled();
});

it("sends the introduction and vCard separately using the supplied assignment and stable keys", async () => {
  const content = { type: "text", format: "plain", text: intro };
  const calls: { req: Request; raw: string }[] = [];
  const responses = [replied({ content }), uploaded(), replied()];
  network.mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    calls.push({ req, raw: await req.text() });
    return responses.shift()!;
  });
  expect(await sendIntroduction(target, "welcome-intro", intro, () => true)).toBe("accepted");
  expect(await send()).toBe("accepted");
  expect(calls.map(({ req }) => req.url)).toEqual([
    root + "/messages",
    root + "/attachments",
    root + "/messages",
  ]);
  expect(calls.map(({ req }) => req.headers.get("idempotency-key"))).toEqual([
    "welcome-intro",
    "upload-welcome-card",
    "welcome-card",
  ]);
  for (const { req } of calls) {
    expect(req.method).toBe("POST");
    expect(req.redirect).toBe("error");
    expect(req.credentials).toBe("omit");
    expect(req.cache).toBe("no-store");
    expect(req.headers.get("Photon-Version")).toBe("2026-07-01");
    expect(req.headers.get("Authorization")).toBe("Bearer fixture");
  }
  const { spaceId, senderId } = target;
  expect(JSON.parse(calls[0].raw)).toEqual({ spaceId, senderId, content });
  expect(JSON.parse(calls[2].raw)).toEqual({ spaceId, senderId, content: sent.content });
  const file = calls[1];
  expect(file.req.headers.get("content-type")).toMatch(/^multipart\/related;/);
  expect(file.raw).toContain(
    JSON.stringify({
      contentType: "text/vcard",
      filename: "Florence.vcf",
      sizeBytes: upload.sizeBytes,
    }),
  );
  expect(file.raw).toContain(
    "Content-Type: text/vcard\r\n\r\n" + florenceCard(target.line) + "\r\n",
  );
  expect(file.raw).not.toContain(sent.addressedTo.handle);
});

it("checks authorization and the pinned target before sending", async () => {
  expect(await send(() => false)).toBe("unknown");
  expect(await sendContactCard({ ...target, senderId: target.personId }, "card", () => true)).toBe(
    "unknown",
  );
  expect(await sendIntroduction(target, "", intro, () => true)).toBe("unknown");
  expect(await sendIntroduction(target, "intro", " ", () => true)).toBe("unknown");
  config.photon.mock = true;
  expect(await send()).toBe("unknown");
  expect(network).not.toHaveBeenCalled();
});

it("leaves an unavailable claim untouched and stops if the receipt can't be read", async () => {
  expect(
    await send(() => {
      throw Error("gone");
    }),
  ).toBe("unknown");
  expect(network).not.toHaveBeenCalled();
});

it("checks again as the SDK finishes encoding the file", async () => {
  let active = true;
  const promise = send(() => active);
  active = false;
  expect(await promise).toBe("unknown");
  expect(network).not.toHaveBeenCalled();
});

it.each(["claim", "credential", "line", "space"])(
  "stops after upload if %s changes",
  async (which) => {
    const pin = { ...target };
    let active = true;
    network.mockImplementationOnce(async () => {
      if (which === "claim") active = false;
      if (which === "credential") config.photon.apiKey = "changed";
      if (which === "line") pin.line = "+12025550103";
      if (which === "space") pin.spaceId = "other";
      return uploaded();
    });
    expect(await sendContactCard(pin, "welcome-card", () => active)).toBe("unknown");
    expect(network).toHaveBeenCalledTimes(1);
  },
);

it.each([
  { id: "" },
  { contentType: "text/plain" },
  { filename: "other.vcf" },
  { sizeBytes: 5 },
  { projectId: "other" },
])("stops on mismatched upload %j", async (change) => {
  network.mockResolvedValueOnce(uploaded(change));
  expect(await send()).toBe("unknown");
  expect(network).toHaveBeenCalledTimes(1);
});

it.each([
  { projectId: "other" },
  { deletedAt: stamp },
  { status: "failed" },
  { parentMessageId: "elsewhere" },
  { content: { ...sent.content, attachmentId: "different" } },
  { space: { ...sent.space, id: "other" } },
  { space: { ...sent.space, participantIds: [target.senderId, "other"] } },
  { space: { ...sent.space, kind: "group" } },
  { sentBy: { ...sent.sentBy, id: "other" } },
  { sentBy: { ...sent.sentBy, handle: "+12025550103" } },
  { addressedTo: { ...sent.addressedTo, id: "other" } },
])("does not accept wrong destination or ambiguous receipt %j", async (change) => {
  network.mockResolvedValueOnce(uploaded()).mockResolvedValueOnce(replied(change));
  expect(await send()).toBe("unknown");
  expect(network).toHaveBeenCalledTimes(2);
});

it("requires the original introduction text in the receipt", async () => {
  network.mockResolvedValueOnce(
    replied({ content: { type: "text", text: "other", format: "plain" } }),
  );
  expect(await sendIntroduction(target, "intro", intro, () => true)).toBe("unknown");
  expect(network).toHaveBeenCalledTimes(1);
});

it.each([
  { status: "delivered", timestamps: { dispatchedAt: stamp, deliveredAt: stamp } },
  {
    status: "accepted",
    timestamps: { dispatchedAt: stamp, acceptedAt: stamp },
    acceptance: { code: "delivery_confirmation_unavailable", message: "No report" },
  },
])("accepts an exact $status receipt without a second send", async (change) => {
  network.mockResolvedValueOnce(uploaded()).mockResolvedValueOnce(replied(change));
  expect(await send()).toBe("accepted");
  expect(network).toHaveBeenCalledTimes(2);
});

it.each([
  [400, "INVALID_ATTACHMENT_REQUEST", "unsupported"],
  [413, "PAYLOAD_TOO_LARGE", "unsupported"],
  [415, "UNSUPPORTED_MEDIA_TYPE", "unsupported"],
  [422, "UNSUPPORTED_CONTENT", "unsupported"],
  [422, "INVALID_CONTENT", "unsupported"],
  [422, "VALIDATION_FAILED", "unsupported"],
  [422, "IDEMPOTENCY_KEY_REUSED", "unknown"],
  [409, "IDEMPOTENCY_REQUEST_IN_PROGRESS", "unknown"],
  [403, "SHARED_LINE_NOT_ASSIGNED", "unknown"],
  [429, "RATE_LIMITED", "unknown"],
  [503, "UPSTREAM_UNAVAILABLE", "unknown"],
  [307, "REDIRECT", "unknown"],
] as const)("handles %i %s without a retry", async (status, code, expected) => {
  network
    .mockResolvedValueOnce(uploaded())
    .mockResolvedValueOnce(Response.json({ code }, { status }));
  expect(await send()).toBe(expected);
  expect(network).toHaveBeenCalledTimes(2);
});

it("can fall back when the upload itself was rejected", async () => {
  network.mockResolvedValueOnce(
    Response.json({ code: "INVALID_ATTACHMENT_REQUEST" }, { status: 400 }),
  );
  expect(await send()).toBe("unsupported");
  expect(network).toHaveBeenCalledTimes(1);
});

it.each([1, 2])("does not retry or signal a fallback on timeout at step %i", async (step) => {
  if (step === 2) network.mockResolvedValueOnce(uploaded());
  network.mockRejectedValueOnce(new DOMException("Timeout", "TimeoutError"));
  expect(await send()).toBe("unknown");
  expect(network).toHaveBeenCalledTimes(step);
});
