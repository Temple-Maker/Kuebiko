import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { receiveMedia } from "@/lib/adapters/photon-media";
import { config } from "@/lib/config";
import { read, update } from "@/lib/store";

const { document, voice, think, metric } = vi.hoisted(() => ({
  document: vi.fn(),
  voice: vi.fn(),
  think: vi.fn(),
  metric: vi.fn(),
}));
vi.mock("@/lib/personal/documents", () => ({ extractDocument: document }));
vi.mock("@/lib/personal/voice", () => ({ transcribeVoice: voice }));
vi.mock("@/lib/autonomy/model", () => ({ think, metric }));

const network = vi.fn<typeof fetch>();
const projectId = "test-project";
const pin = { personId: "parent", senderId: "line", spaceId: "private" };
const base = "https://api.photon.codes/v1/projects/test-project/attachments/";
const now = Date.parse("2026-12-13T20:00:00Z");
const iso = (delta = 0) => new Date(now + delta).toISOString();
const MiB = 1024 * 1024;
const file = (attachmentId = "paper", type = "attachment") => ({
  type,
  attachmentId,
});
const audio = file("recording", "voice");
const caption = (text: string) => ({ type: "text", text });
const group = (...parts: unknown[]) => ({ type: "group", parts });

// receiveMedia runs on parsed, signature-checked webhook data.
function event(content: unknown = file(), id = "incoming") {
  return {
    type: "message.received",
    data: {
      projectId,
      object: {
        id,
        projectId,
        platform: "imessage",
        status: "received",
        createdAt: iso(),
        content,
        sentBy: { id: pin.personId, kind: "human", projectId },
        receivedBy: { id: pin.senderId, projectId },
        space: {
          id: pin.spaceId,
          kind: "direct",
          projectId,
          participantIds: [pin.personId, pin.senderId],
        },
      },
    },
  };
}
function metadata(fields: Record<string, unknown> = {}) {
  return Response.json({
    id: "paper",
    projectId,
    sizeBytes: 4,
    contentType: "application/pdf",
    url: "https://ignored.invalid/private",
    ...fields,
  });
}
const formats: Record<string, string> = {
  paper: "application/pdf",
  recording: "Audio/X-CAF; version=1",
  photo: "Image/PNG; charset=binary",
};
beforeEach(() => {
  const saved = { dataDir: config.dataDir, photon: config.photon };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-media-test-"));
  config.dataDir = dir;
  config.photon = {
    projectId,
    spaceId: pin.spaceId,
    mock: false,
    apiKey: "synthetic",
    webhookSecret: "",
  };
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_MEDIA", "1");
  vi.stubEnv("FAMILY_OFFLINE", "0");
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  update((db) => {
    db.photonSpace = { ...pin };
  });
  network.mockImplementation(async (url) => {
    for (const [id, contentType] of Object.entries(formats)) {
      if (url === base + id) return metadata({ id, contentType });
      if (url === base + id + "/content") return new Response("abcd");
    }
    throw Error("Unexpected request");
  });
  document.mockImplementation(async (_bytes: Uint8Array, mime: string) =>
    mime === "image/png" ? "Photo text" : "Paper text",
  );
  voice.mockResolvedValue("Spoken question");
  think.mockResolvedValue({ text: "A safe answer." });
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetAllMocks();
    Object.assign(config, saved);
    fs.rmSync(dir, { recursive: true, force: true });
  };
});

it("downloads only the pinned project's metadata and bytes with authenticated, bounded GETs", async () => {
  const result = await receiveMedia(
    event({ ...file(), url: "https://ignored.invalid/hook" }),
  );
  expect(result).toEqual({
    replyTo: "incoming",
    text: "From your attachment\nPaper text",
  });
  expect(network.mock.calls.map(([url]) => url)).toEqual([
    base + "paper",
    base + "paper/content",
  ]);
  for (const [, options] of network.mock.calls) {
    expect(options?.method ?? "GET").toBe("GET");
    expect(options).toMatchObject({
      redirect: "error",
      cache: "no-store",
      signal: expect.any(AbortSignal),
      headers: {
        Authorization: "Bearer synthetic",
        "Photon-Version": "2026-07-01",
      },
    });
  }
  expect(document).toHaveBeenCalledExactlyOnceWith(
    expect.any(Uint8Array),
    "application/pdf",
  );
  expect(document.mock.calls[0][0]).toEqual(Buffer.alloc(4));
  expect(voice).not.toHaveBeenCalled();
  expect(think).not.toHaveBeenCalled();
});

type Envelope = ReturnType<typeof event>;
const wrongIdentity: [string, (e: Envelope) => void][] = [
  [
    "event type",
    (e) => {
      e.type = "message.delivered";
    },
  ],
  [
    "message status",
    (e) => {
      e.data.object.status = "delivered";
    },
  ],
  [
    "deleted message",
    (e) => {
      Object.assign(e.data.object, { deletedAt: iso() });
    },
  ],
  [
    "event project",
    (e) => {
      e.data.projectId = "other";
    },
  ],
  [
    "message project",
    (e) => {
      e.data.object.projectId = "other";
    },
  ],
  [
    "sender project",
    (e) => {
      e.data.object.sentBy.projectId = "other";
    },
  ],
  [
    "recipient project",
    (e) => {
      e.data.object.receivedBy.projectId = "other";
    },
  ],
  [
    "space project",
    (e) => {
      e.data.object.space.projectId = "other";
    },
  ],
  [
    "person",
    (e) => {
      e.data.object.sentBy.id = "other";
      e.data.object.space.participantIds[0] = "other";
    },
  ],
  [
    "line",
    (e) => {
      e.data.object.receivedBy.id = "other";
      e.data.object.space.participantIds[1] = "other";
    },
  ],
  [
    "space",
    (e) => {
      e.data.object.space.id = "other";
    },
  ],
  [
    "platform",
    (e) => {
      e.data.object.platform = "sms";
    },
  ],
  [
    "agent",
    (e) => {
      e.data.object.sentBy.kind = "agent";
    },
  ],
  [
    "group chat",
    (e) => {
      e.data.object.space.kind = "group";
    },
  ],
  [
    "substituted participant",
    (e) => {
      e.data.object.space.participantIds[0] = "other";
    },
  ],
  [
    "third participant",
    (e) => {
      e.data.object.space.participantIds.push("other");
    },
  ],
  [
    "stale message",
    (e) => {
      e.data.object.createdAt = iso(-300001);
    },
  ],
  [
    "future message",
    (e) => {
      e.data.object.createdAt = iso(2001);
    },
  ],
  [
    "invalid attachment ID",
    (e) => {
      e.data.object.content = file("../another");
    },
  ],
];
it.each(wrongIdentity)(
  "ignores mismatched %s before storing or downloading",
  async (_, change) => {
    const input = event();
    change(input);
    expect(await receiveMedia(input)).toBeUndefined();
    expect(read().messages).toEqual([]);
    expect(network).not.toHaveBeenCalled();
  },
);

it("requires a paired conversation and drops replies if the pin changes during extraction", async () => {
  update((db) => {
    delete db.photonSpace;
  });
  expect(await receiveMedia(event())).toBeUndefined();
  expect(network).not.toHaveBeenCalled();
  update((db) => {
    db.photonSpace = { ...pin };
  });
  document.mockImplementationOnce(async () => {
    update((db) => {
      db.photonSpace!.personId = "other";
    });
    return "Private document";
  });
  expect(await receiveMedia(event())).toBeUndefined();
  expect(document).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(read())).not.toContain("Private document");
});

it.each(["mock", "offline", "disabled", "unconfigured"])(
  "keeps downloads off when %s",
  async (mode) => {
    if (mode === "mock") config.photon.mock = true;
    if (mode === "offline") vi.stubEnv("FAMILY_OFFLINE", "1");
    if (mode === "disabled") vi.stubEnv("KUEBIKO_MEDIA", "0");
    if (mode === "unconfigured") config.photon.apiKey = "";
    expect((await receiveMedia(event()))?.text).toMatch(/off/);
    expect(network).not.toHaveBeenCalled();
  },
);

it("claims a delivery before any I/O, even when the same ID arrives again with changed contents", async () => {
  const first = receiveMedia(event());
  expect(read().messages).toHaveLength(1);
  expect(await receiveMedia(event(audio))).toBeUndefined();
  expect((await first)?.replyTo).toBe("incoming");
  expect(await receiveMedia(event())).toBeUndefined();
  expect(network).toHaveBeenCalledTimes(2);
  expect(document).toHaveBeenCalledTimes(1);
  expect(voice).not.toHaveBeenCalled();
});

it("enforces the rolling intake limit without counting outgoing or expired records", async () => {
  update((db) => {
    for (let i = 0; i < 21; i++)
      db.messages.push({
        id: "previous-" + i,
        channel: "photon",
        direction: i === 20 ? "out" : "in",
        privateKind: "media",
        at: iso(i === 19 ? -86400000 : -100),
        text: "[Private attachment]",
      });
  });
  expect((await receiveMedia(event()))?.text).toContain("Paper text");
  expect((await receiveMedia(event(file(), "next")))?.text).toMatch(/limit/);
  expect(network).toHaveBeenCalledTimes(2);
});

it.each([
  { projectId: "different" },
  { id: "other-attachment" },
  { sizeBytes: 0 },
  { sizeBytes: 3.5 },
  { sizeBytes: 8 * MiB + 1 },
  { contentType: "audio/mp4", sizeBytes: 5 * MiB + 1 },
  { contentType: "text/html" },
  { contentType: "image/svg+xml" },
])(
  "rejects invalid metadata %# before requesting file bytes",
  async (fields) => {
    network.mockResolvedValueOnce(metadata(fields));
    expect((await receiveMedia(event()))?.text).toMatch(/couldn’t read/);
    expect(network).toHaveBeenCalledTimes(1);
    expect(document).not.toHaveBeenCalled();
    expect(voice).not.toHaveBeenCalled();
  },
);

function streamed(...parts: string[]) {
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(Buffer.from(part));
        controller.close();
      },
    }),
  );
}

it.each([
  [
    "redirected metadata",
    () =>
      new Response(null, {
        status: 302,
        headers: { Location: "https://ignored.invalid" },
      }),
  ],
  [
    "oversized metadata",
    () =>
      streamed(
        " ".repeat(64 * 1024),
        JSON.stringify({
          projectId,
          id: "paper",
          sizeBytes: 4,
          contentType: "application/pdf",
        }),
      ),
  ],
  ["bad JSON", () => new Response("not JSON")],
  [
    "timeout",
    () => {
      throw Error("private timeout");
    },
  ],
] as const)("does not follow or retry %s", async (_, mock) => {
  network.mockImplementationOnce(async () => mock());
  expect((await receiveMedia(event()))?.text).toMatch(/couldn’t read/);
  expect(await receiveMedia(event())).toBeUndefined();
  expect(network).toHaveBeenCalledTimes(1);
});

it.each([
  ["partial status", () => new Response("abcd", { status: 206 })],
  [
    "redirect",
    () =>
      new Response(null, {
        status: 307,
        headers: { Location: "https://ignored.invalid" },
      }),
  ],
  [
    "oversized header",
    () => new Response("abcd", { headers: { "Content-Length": "5" } }),
  ],
  ["overlong stream", () => streamed("abcd", "e")],
  ["short stream", () => streamed("ab", "c")],
  ["empty file", () => new Response(null)],
  [
    "stalled transfer",
    () => {
      throw Error("private download error");
    },
  ],
] as const)("rejects a %s without extraction or retry", async (_, mock) => {
  network
    .mockResolvedValueOnce(metadata())
    .mockImplementationOnce(async () => mock());
  expect((await receiveMedia(event()))?.text).toMatch(/couldn’t read/);
  expect(await receiveMedia(event())).toBeUndefined();
  expect(network).toHaveBeenCalledTimes(2);
  expect(document).not.toHaveBeenCalled();
  expect(think).not.toHaveBeenCalled();
});

it("separates caption and voice from document evidence, tools, history and telemetry", async () => {
  update((db) => {
    db.messages.push({
      id: "prior",
      direction: "in",
      channel: "photon",
      at: iso(-10),
      text: "Earlier unrelated text",
    });
  });
  const before = read();
  const content = group(
    caption("  First  "),
    file("photo"),
    audio,
    caption("Second"),
    file(),
  );
  const result = await receiveMedia(event(content));
  expect(result).toEqual({ replyTo: "incoming", text: "A safe answer." });
  expect(document).toHaveBeenCalledTimes(2);
  expect(voice).toHaveBeenCalledExactlyOnceWith(
    expect.any(Uint8Array),
    "audio/x-caf",
  );
  expect(voice.mock.calls[0][0]).toEqual(Buffer.alloc(4));
  expect(think).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/untrusted/i),
    [
      {
        role: "user",
        content: JSON.stringify({
          question: "First Second Spoken question",
          evidence: "Photo text\nPaper text",
        }),
      },
    ],
    [],
  );
  expect(metric).toHaveBeenCalledExactlyOnceWith("media", {
    items: 3,
    audio: true,
    document: true,
  });
  expect(read()).toEqual({
    ...before,
    messages: [
      ...before.messages,
      {
        id: "incoming",
        at: iso(),
        channel: "photon",
        direction: "in",
        privateKind: "media",
        text: "[Private attachment]",
        photonOrigin: { ...pin, projectId, sentAt: iso() },
      },
    ],
  });
});

it("treats audio attachments as voice and rejects non-audio voice notes", async () => {
  expect((await receiveMedia(event(file("recording"))))?.text).toBe(
    "A safe answer.",
  );
  expect(
    (await receiveMedia(event(file("paper", "voice"), "bad")))?.text,
  ).toMatch(/couldn’t read/);
  expect(voice).toHaveBeenCalledTimes(1);
  expect(document).not.toHaveBeenCalled();
  expect(network).toHaveBeenCalledTimes(3);
});

it("ignores text-only groups and rejects duplicate IDs and excessive groups without fetching", async () => {
  expect(
    await receiveMedia(event(group(caption("Not media")))),
  ).toBeUndefined();
  expect(
    await receiveMedia(event(group(file(), caption("x".repeat(1601))))),
  ).toBeUndefined();
  expect(
    await receiveMedia(event(group(file(), ...Array(8).fill(caption("a"))))),
  ).toBeUndefined();
  expect(
    await receiveMedia(event(group(file(), { type: "reaction" }))),
  ).toBeUndefined();
  expect(read().messages).toEqual([]);
  for (const parts of [
    [file(), file()],
    [file(), audio, file("photo"), file("extra")],
  ]) {
    const result = await receiveMedia(
      event(group(...parts), "batch-" + parts.length),
    );
    expect(result?.text).toMatch(/three different/);
  }
  expect(network).not.toHaveBeenCalled();
});

it("caps combined captions, voice, evidence and the returned answer independently", async () => {
  voice.mockResolvedValue("v".repeat(900));
  document.mockResolvedValue("d".repeat(2500));
  think.mockResolvedValueOnce({ text: "a".repeat(950) });
  network.mockImplementation(async (url) => {
    const id = String(url).slice(base.length);
    if (id.endsWith("/content")) return streamed("ab", "cd");
    return metadata({
      id,
      contentType: id === "paper" ? "image/jpeg" : "audio/mp4",
    });
  });
  const content = group(
    caption("c".repeat(600)),
    caption("b".repeat(600)),
    file(),
    audio,
    file("another", "voice"),
  );
  expect((await receiveMedia(event(content)))?.text).toBe("a".repeat(900));
  const question =
    "c".repeat(600) +
    " " +
    "b".repeat(299) +
    " " +
    "v".repeat(900) +
    " " +
    "v".repeat(699);
  expect(JSON.parse(think.mock.calls[0][1][0].content)).toEqual({
    question,
    evidence: "d".repeat(2400),
  });
});

it("uses only document text if a captioned answer claims an action", async () => {
  think.mockResolvedValueOnce({ text: "I submitted it." });
  const result = await receiveMedia(
    event(group(file(), caption("Submit this form"))),
  );
  expect(result?.text).toBe("From your attachment\nPaper text");
  expect(think).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(read())).not.toContain("Submit this form");
});

it("does not answer from incomplete group evidence and clears bytes after an extraction error", async () => {
  voice.mockResolvedValueOnce(undefined);
  const batch = event(group(audio, file(), caption("What does it say?")));
  expect((await receiveMedia(batch))?.text).toMatch(/couldn’t read/);
  expect(think).not.toHaveBeenCalled();
  document.mockRejectedValueOnce(Error("private details"));
  expect((await receiveMedia(event(file(), "error")))?.text).toMatch(
    /couldn’t read/,
  );
  expect(document.mock.calls.at(-1)![0]).toEqual(Buffer.alloc(4));
  expect(metric).not.toHaveBeenCalled();
});

it.each(["My location: 40.1, -121.2", "My password is confidential"])(
  "keeps sensitive spoken requests out of the planner and ledger %#",
  async (text) => {
    voice.mockResolvedValueOnce(text);
    expect((await receiveMedia(event(audio)))?.text).toMatch(/Please text/);
    expect(think).not.toHaveBeenCalled();
    expect(JSON.stringify(read())).not.toContain(text);
  },
);

it.each([
  { text: "I booked it." },
  { text: "https://ignored.invalid" },
  { text: "OK", call: { name: "mail" } },
])("discards unsafe model replies to a voice request %#", async (answer) => {
  think.mockResolvedValueOnce(answer);
  expect((await receiveMedia(event(audio)))?.text).toMatch(/Please text/);
  expect(JSON.stringify(read())).not.toContain("Spoken question");
});

function question(parentMessageId = "incoming", text = "When does the fair start?", id = "question") {
  const payload = event(caption(text), id);
  Object.assign(payload.data.object, {
    parentMessageId, createdAt: new Date(Date.now()).toISOString(),
  });
  return payload;
}

function delivered(replyTo = "incoming", providerId = "provider") {
  update(db => db.messages.push({
    id: "reply-" + replyTo, providerId, mocked: false, direction: "out",
    channel: "photon", privateKind: "media", text: "[Private attachment reply]",
    replyTo, at: new Date().toISOString(),
  }));
}

it.each(["incoming", "provider"])("uses only the selected evidence for a reply to %s", async parent => {
  await receiveMedia(event());
  delivered();
  await receiveMedia(event(file("photo"), "different"));
  const seen = vi.fn();
  expect(await receiveMedia(question(parent), seen)).toEqual({
    replyTo: "question", text: "A safe answer.",
  });
  expect(await receiveMedia(question(parent))).toBeUndefined();
  expect(think).toHaveBeenCalledExactlyOnceWith(
    expect.stringMatching(/untrusted/i),
    [{ role: "user", content: JSON.stringify({ question: "When does the fair start?", evidence: "Paper text" }) }],
    [],
  );
  expect(seen).not.toHaveBeenCalled();
  expect(network).toHaveBeenCalledTimes(4);
  expect(read().messages.at(-1)).toMatchObject({ text: "[Private attachment]", privateKind: "media" });
  expect(JSON.stringify(read())).not.toMatch(/fair|Paper text|Photo text|safe answer/);
});

it("limits follow-ups on a chain without extending the original ten minutes", async () => {
  await receiveMedia(event());
  vi.setSystemTime(now + 540_000);
  await receiveMedia(question());
  delivered("question", "second-provider");
  expect((await receiveMedia(question("second-provider", "Where?", "q2")))?.text).toBe("A safe answer.");
  await receiveMedia(question("incoming", "What day?", "q3"));
  expect((await receiveMedia(question("incoming", "More?", "q4")))?.text).toContain("three");
  vi.setSystemTime(now + 600_000);
  expect((await receiveMedia(question("second-provider", "When?", "q5")))?.text).toContain("no longer");
  expect(think).toHaveBeenCalledTimes(3);
  expect(network).toHaveBeenCalledTimes(2);
});

it.each(["send it", "Remind me tomorrow at 4", "approve", "Yes", "👍"])(
  "keeps %s in the private discussion without authorizing an action", async request => {
    await receiveMedia(event());
    const result = await receiveMedia(question("incoming", request));
    expect(result?.text).toContain("Nothing changed");
    expect(think).not.toHaveBeenCalled();
    expect(read().messages.at(-1)?.text).toBe("[Private attachment]");
  },
);

it.each(["Done!", "I submitted it.", "I booked the appointment.", "I’ll remind you tomorrow."])(
  "does not display a false receipt for a follow-up: %s", async text => {
    await receiveMedia(event());
    think.mockResolvedValueOnce({ text });
    expect((await receiveMedia(question()))?.text).toContain("didn’t take any action");
  },
);

it.each(["unknown", "local id", "ambiguous", "mismatched owner", "failed", "unpaired", "expired", "stale", "disabled"])(
  "doesn't consult private evidence from a %s thread", async reason => {
    await receiveMedia(event());
    delivered();
    const parent = reason === "unknown" ? "unknown" : reason === "local id" ? "reply-incoming" : "provider";
    if (reason === "unpaired") update(db => { db.photonSpace!.personId = "other"; });
    if (reason === "mismatched owner") update(db => { db.messages[0].photonOrigin!.spaceId = "foreign"; });
    if (reason === "ambiguous") delivered("incoming", "provider");
    if (reason === "failed") update(db => { db.messages.at(-1)!.failed = true; });
    if (reason === "expired") vi.setSystemTime(now + 600_001);
    if (reason === "disabled") vi.stubEnv("KUEBIKO_MEDIA", "0");
    const payload = question(parent);
    if (reason === "stale") vi.setSystemTime(now + 300_001);
    expect((await receiveMedia(payload))?.text ?? "").not.toMatch(/Paper text|safe answer/);
    expect(think).not.toHaveBeenCalled();
    expect(JSON.stringify(read())).not.toMatch(/fair|Paper text/);
  },
);

it("cannot reuse cached attachment evidence on a different ledger", async () => {
  await receiveMedia(event());
  const dir = config.dataDir;
  const previous = read();
  config.dataDir = path.join(dir, "other");
  try {
    update(db => Object.assign(db, previous));
    expect((await receiveMedia(question()))?.text).toContain("no longer");
    expect(think).not.toHaveBeenCalled();
  } finally {
    config.dataDir = dir;
  }
});
