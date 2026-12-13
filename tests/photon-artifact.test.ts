import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { sendArtifactPdf } from "@/lib/adapters/photon-artifact";
import { config } from "@/lib/config";
import { read, update, type Message } from "@/lib/store";

const network = vi.fn<typeof fetch>();
const stamp = "2026-12-13T20:00:00.000Z";
const projectId = "test-project";
const pin = { spaceId: "private", senderId: "line", personId: "parent" };
const root = "https://api.photon.codes/v1/projects/" + projectId;
const ctx = {
  by: "photon",
  photonId: "inbound",
  sentAt: stamp,
  parentMessageId: "earlier",
};
const text =
  "Could you give me a PDF of last week's plan, maybe call it personal.pdf?";
const inbound: Message = {
  channel: "photon",
  direction: "in",
  id: ctx.photonId,
  at: stamp,
  text,
  photonOrigin: { ...pin, projectId, sentAt: stamp },
};
const pdf = Buffer.from(
  "%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n",
);
const upload = {
  id: "uploaded",
  projectId,
  contentType: "application/pdf",
  filename: "brief.pdf",
  sizeBytes: pdf.length,
  createdAt: stamp,
  updatedAt: stamp,
};
const identity = { projectId, platform: "imessage", metadata: {}, details: {} };
const sent = {
  id: "remote",
  projectId,
  platform: "imessage",
  metadata: {},
  createdAt: stamp,
  updatedAt: stamp,
  deletedAt: null,
  status: "dispatched",
  timestamps: { dispatchedAt: stamp },
  parentMessageId: ctx.photonId,
  space: {
    ...identity,
    id: pin.spaceId,
    kind: "direct",
    participantIds: [pin.personId, pin.senderId],
  },
  sentBy: { ...identity, id: pin.senderId, kind: "agent", handle: "assistant" },
  content: { type: "attachment", attachmentId: upload.id },
};
const send = () => sendArtifactPdf(text, ctx, pdf, "brief");
const claims = () => read().messages.filter((m) => m.direction === "out");
const uploaded = (fields: object = {}) =>
  Response.json({ ...upload, ...fields }, { status: 201 });
const replied = (fields: object = {}) =>
  Response.json({ ...sent, ...fields }, { status: 202 });

// Exercise the installed SDK, substituting only the network boundary.
beforeEach(() => {
  const saved = { dataDir: config.dataDir, photon: config.photon };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-artifact-test-"));
  config.dataDir = dir;
  config.photon = {
    projectId,
    spaceId: pin.spaceId,
    mock: false,
    apiKey: "synthetic",
    webhookSecret: "synthetic",
  };
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_ARTIFACTS", "1");
  vi.stubEnv("FAMILY_OFFLINE", "0");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse(stamp));
  update((db) => {
    db.photonSpace = { ...pin };
    db.messages.push(inbound);
  });
  vi.stubGlobal("fetch", network);
  network.mockImplementation(async (input, init) => {
    const { url } = new Request(input, init);
    if (url === root + "/attachments") return uploaded();
    if (url === root + "/messages") return replied();
    throw Error("Unexpected request");
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    network.mockReset();
    Object.assign(config, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  };
});

it("claims before upload, then replies to the signed inbound with only the pinned attachment", async () => {
  const calls: { req: Request; body: string; rows: Message[] }[] = [];
  network.mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    calls.push({ req, body: await req.text(), rows: claims() });
    return req.url === root + "/attachments" ? uploaded() : replied();
  });
  const result = await send();
  expect(calls.map((c) => c.req.url)).toEqual([
    root + "/attachments",
    root + "/messages",
  ]);
  expect(result).toBe("accepted");
  const [file, reply] = calls;
  const key = reply.req.headers.get("Idempotency-Key");
  expect(key).toMatch(/^artifact-[0-9a-f]{64}$/);
  expect(file.req.headers.get("Idempotency-Key")).toBe(
    key?.replace("artifact-", "artifact-upload-"),
  );
  const row = {
    id: key,
    channel: "photon",
    direction: "out",
    mocked: false,
    at: stamp,
    text: "[Private PDF]",
    replyTo: ctx.photonId,
    privateKind: "artifact",
  };
  for (const { req, rows } of calls) {
    expect(rows).toEqual([row]);
    expect(req.method).toBe("POST");
    expect(req.headers.get("Photon-Version")).toBe("2026-07-01");
    expect(req.headers.get("Authorization")).toBe("Bearer synthetic");
    expect(req.redirect).toBe("error");
    expect(req.cache).toBe("no-store");
    expect(req.credentials).toBe("omit");
  }
  expect(file.req.headers.get("content-type")).toMatch(
    /^multipart\/related; boundary=/,
  );
  expect(file.body).toContain(
    JSON.stringify({
      contentType: upload.contentType,
      filename: "brief.pdf",
      sizeBytes: pdf.length,
    }),
  );
  expect(file.body).toContain(
    "Content-Type: application/pdf\r\n\r\n" + pdf.toString() + "\r\n",
  );
  expect(file.body).not.toContain("personal.pdf");
  expect(JSON.parse(reply.body)).toEqual({
    spaceId: pin.spaceId,
    senderId: pin.senderId,
    parentMessageId: ctx.photonId,
    content: sent.content,
  });
  expect(claims()).toEqual([{ ...row, providerId: sent.id }]);
});

it("copies the selected bytes, permits 2 MiB and uses only the fixed onepager filename", async () => {
  const bytes = Buffer.alloc(2 * 1024 * 1024 + 2, 32);
  const data = bytes.subarray(1, -1);
  data.write("%PDF-2.0\n");
  data.write("%%EOF", data.length - 5);
  let body = "";
  network.mockImplementationOnce(async (input, init) => {
    body = await new Request(input, init).text();
    return uploaded({ filename: "onepager.pdf", sizeBytes: data.length });
  });
  const sending = sendArtifactPdf(text, ctx, data, "onepager");
  bytes.fill(0);
  expect(await sending).toBe("accepted");
  expect(body).toContain('"filename":"onepager.pdf"');
  expect(body).toContain("%PDF-2.0");
});

it.each([
  {
    status: "accepted",
    timestamps: { dispatchedAt: stamp, acceptedAt: stamp },
    acceptance: {
      code: "delivery_confirmation_unavailable",
      message: "No delivery report.",
    },
  },
  {
    status: "delivered",
    timestamps: { dispatchedAt: stamp, deliveredAt: stamp },
  },
])("records $status as provider acceptance only", async (fields) => {
  network
    .mockResolvedValueOnce(uploaded())
    .mockResolvedValueOnce(replied(fields));
  expect(await send()).toBe("accepted");
  expect(claims()[0].providerId).toBe(sent.id);
});

it("serializes competing renders across layouts and never replays an accepted request", async () => {
  expect(
    await Promise.all([send(), sendArtifactPdf(text, ctx, pdf, "onepager")]),
  ).toEqual(["accepted", "duplicate"]);
  expect(await send()).toBe("duplicate");
  expect(network).toHaveBeenCalledTimes(2);
  expect(claims()).toHaveLength(1);
});

it("rejects non-PDF, incomplete or oversized content and user-specified filenames before claiming", async () => {
  for (const invalid of [
    Buffer.alloc(0),
    Buffer.from("text\n%%EOF"),
    Buffer.from("%PDF-1.7\n"),
    Buffer.concat([pdf, Buffer.from("trailing")]),
    Buffer.concat([pdf, Buffer.alloc(2 * 1024 * 1024, 32)]),
  ]) {
    expect(await sendArtifactPdf(text, ctx, invalid, "brief")).toBe(
      "unsupported",
    );
  }
  expect(await sendArtifactPdf(text, ctx, pdf, "custom.pdf" as "brief")).toBe(
    "unsupported",
  );
  expect(claims()).toEqual([]);
  expect(network).not.toHaveBeenCalled();
});

it("requires the unmodified signed text, phone source, message ID and exact timestamp", async () => {
  for (const change of [
    { by: "web" },
    { photonId: "other" },
    { sentAt: undefined },
    { sentAt: "2026-12-13T19:59:59.000Z" },
  ]) {
    expect(
      await sendArtifactPdf(text, { ...ctx, ...change }, pdf, "brief"),
    ).toBe("unsupported");
  }
  expect(await sendArtifactPdf(text + " ", ctx, pdf, "brief")).toBe(
    "unsupported",
  );
  expect(network).not.toHaveBeenCalled();
  expect(claims()).toEqual([]);
});

it.each([
  ["disabled", () => vi.stubEnv("KUEBIKO_ARTIFACTS", "0")],
  ["offline", () => vi.stubEnv("FAMILY_OFFLINE", "1")],
  ["mock", () => (config.photon.mock = true)],
  ["unsigned", () => (config.photon.webhookSecret = "")],
  ["expired", () => vi.setSystemTime(Date.parse(stamp) + 300000)],
  ["future", () => vi.setSystemTime(Date.parse(stamp) - 1)],
  ["different line", () => vi.stubEnv("PHOTON_SENDER_ID", "other")],
  ["different project", () => (config.photon.projectId = "elsewhere")],
  ["different space", () => (config.photon.spaceId = "other")],
  [
    "different person",
    () => update((db) => (db.photonSpace!.personId = "other")),
  ],
  ["no origin", () => update((db) => delete db.messages[0].photonOrigin)],
  [
    "private transcript",
    () => update((db) => (db.messages[0].privateKind = "media")),
  ],
  ["ambiguous inbound", () => update((db) => db.messages.push(inbound))],
  [
    "newer message",
    () =>
      update((db) => db.messages.push({ ...inbound, id: "new", text: "Wait" })),
  ],
] satisfies [string, () => void][])(
  "makes no claim or request for %s",
  async (_, change) => {
    change();
    expect(await send()).toBe("unsupported");
    expect(network).not.toHaveBeenCalled();
    expect(claims()).toEqual([]);
  },
);

it.each([
  ["pairing", () => update((db) => (db.photonSpace!.personId = "other"))],
  ["text", () => update((db) => (db.messages[0].text = "altered"))],
  ["freshness", () => vi.setSystemTime(Date.parse(stamp) + 300000)],
  ["flag", () => vi.stubEnv("KUEBIKO_ARTIFACTS", "0")],
  [
    "newer input",
    () =>
      update((db) =>
        db.messages.push({ ...inbound, id: "cancel", text: "Never mind" }),
      ),
  ],
] satisfies [string, () => void][])(
  "stops after upload when %s changes",
  async (_, change) => {
    network.mockImplementationOnce(async () => {
      change();
      return uploaded();
    });
    expect(await send()).toBe("unknown");
    expect(network).toHaveBeenCalledTimes(1);
    expect(claims()[0].providerId).toBeUndefined();
  },
);

it.each([
  { projectId: "other" },
  { id: "" },
  { contentType: "text/plain" },
  { sizeBytes: 1 },
  { filename: "wrong.pdf" },
])("does not send an unmatched upload %j", async (fields) => {
  network.mockResolvedValueOnce(uploaded(fields));
  expect(await send()).toBe("unknown");
  expect(await send()).toBe("duplicate");
  expect(network).toHaveBeenCalledTimes(1);
});

it.each([
  { id: ctx.photonId },
  { id: "used" },
  { status: "failed" },
  { projectId: "other" },
  { parentMessageId: "other" },
  { space: { ...sent.space, kind: "group" } },
  { space: { ...sent.space, id: "other" } },
  { space: { ...sent.space, participantIds: [pin.senderId, "other"] } },
  { sentBy: { ...sent.sentBy, id: "other" } },
  { content: { ...sent.content, attachmentId: "other" } },
])("does not accept an ambiguous reply %j", async (fields) => {
  update((db) =>
    db.messages.unshift({
      ...inbound,
      direction: "out",
      id: "older",
      providerId: "used",
    }),
  );
  network
    .mockResolvedValueOnce(uploaded())
    .mockResolvedValueOnce(replied(fields));
  expect(await send()).toBe("unknown");
  expect(await send()).toBe("duplicate");
  expect(network).toHaveBeenCalledTimes(2);
  expect(claims().at(-1)?.providerId).toBeUndefined();
});

it.each([1, 2])(
  "never retries request %i after an uncertain response",
  async (step) => {
    if (step === 2) network.mockResolvedValueOnce(uploaded());
    network.mockRejectedValueOnce(
      new DOMException("No response", "TimeoutError"),
    );
    expect(await send()).toBe("unknown");
    expect(await send()).toBe("duplicate");
    expect(network).toHaveBeenCalledTimes(step);
    expect(claims()[0].providerId).toBeUndefined();
  },
);

it.each([307, 429, 503])(
  "never follows a redirect or retries HTTP %i",
  async (status) => {
    network.mockResolvedValueOnce(
      new Response(null, {
        status,
        headers: { location: "https://untrusted.invalid" },
      }),
    );
    expect(await send()).toBe("unknown");
    expect(await send()).toBe("duplicate");
    expect(network).toHaveBeenCalledTimes(1);
  },
);
