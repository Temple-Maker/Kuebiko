import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { transcribeVoice } from "../lib/personal/voice";

const { spawn, installed } = vi.hoisted(() => ({
  spawn: vi.fn(),
  installed: vi.fn(),
}));
vi.mock("node:child_process", () => ({ spawn }));
vi.mock("node:fs", () => ({ existsSync: installed }));
const network = vi.fn<typeof fetch>();
beforeEach(() => {
  vi.stubEnv("OPENAI_API_KEY", "synthetic");
  vi.stubGlobal("fetch", network);
  network.mockImplementation(async () =>
    Response.json({ text: "  Water the plants!  " }),
  );
  installed.mockReturnValue(true);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.resetAllMocks();
});

// Synthetic container structures. No captured audio or live API is needed.
function box(type: string, ...parts: Buffer[]) {
  const head = Buffer.alloc(8);
  head.write(type, 4);
  const out = Buffer.concat([head, ...parts]);
  out.writeUInt32BE(out.length);
  return out;
}
function m4a(seconds = 2, handler = "soun") {
  const mdhd = Buffer.alloc(24);
  mdhd.writeUInt32BE(48_000, 12);
  mdhd.writeUInt32BE(seconds * 48_000, 16);
  const track = box(
    "trak",
    box(
      "mdia",
      box("mdhd", mdhd),
      box("hdlr", Buffer.alloc(8), Buffer.from(handler)),
    ),
  );
  return Buffer.concat([
    box("ftyp", Buffer.from("M4A "), Buffer.alloc(4)),
    box("moov", track),
    box("mdat", Buffer.alloc(20)),
  ]);
}
function chunk(type: string, body: Buffer) {
  const head = Buffer.alloc(12);
  head.write(type);
  head.writeBigInt64BE(BigInt(body.length), 4);
  return Buffer.concat([head, body]);
}
function caf() {
  const description = Buffer.alloc(32);
  description.writeDoubleBE(48_000);
  description.write("opus", 8);
  description.writeUInt32BE(960, 20);
  description.writeUInt32BE(1, 24);
  return Buffer.concat([
    Buffer.from("caff\x00\x01\x00\x00"),
    chunk("desc", description),
    chunk("free", Buffer.alloc(4000)),
    chunk("info", Buffer.from("private metadata")),
    chunk("data", Buffer.alloc(32)),
    chunk("pakt", Buffer.alloc(24)),
  ]);
}
function converter() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    kill: vi.fn(),
  });
  spawn.mockReturnValue(child);
  return child;
}

it.each(["audio/m4a", "Audio/MP4; codecs=mp4a.40.2", "audio/x-m4a"])(
  "sends only a validated %s slice to the fixed endpoint",
  async (type) => {
    const audio = m4a();
    const input = Buffer.concat([
      Buffer.from("private"),
      audio,
      Buffer.from("extra"),
    ]);
    const transcript = await transcribeVoice(
      input.subarray(7, 7 + audio.length),
      type,
    );
    expect(transcript).toBe("Water the plants!");
    expect(spawn).not.toHaveBeenCalled();
    expect(network).toHaveBeenCalledTimes(1);
    const [url, request] = network.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(request).toMatchObject({
      method: "POST",
      redirect: "error",
      cache: "no-store",
      headers: { Authorization: "Bearer synthetic" },
      signal: expect.any(AbortSignal),
    });
    const body = request?.body as FormData;
    expect([...body.keys()].sort()).toEqual(["file", "model"]);
    expect(body.get("model")).toBe("gpt-transcribe");
    const file = body.get("file") as File;
    expect(file.name).toBe("note.m4a");
    expect(file.type).toBe("audio/mp4");
    expect(Buffer.from(await file.arrayBuffer())).toEqual(audio);
  },
);

it("does no work without an API key", async () => {
  vi.stubEnv("OPENAI_API_KEY", "");
  expect(await transcribeVoice(caf(), "audio/caf")).toBeUndefined();
  expect(await transcribeVoice(m4a(), "audio/mp4")).toBeUndefined();
  expect(spawn).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});

it("rejects mismatches, invalid boxes, long recordings and unsupported media before processing", async () => {
  const badLength = caf();
  badLength.writeBigInt64BE(-2n, 12);
  const oversized = Buffer.concat([
    m4a(),
    box("free", Buffer.alloc(5 * 1024 * 1024)),
  ]);
  const inputs: [Buffer, string][] = [
    [m4a(), "video/mp4"],
    [m4a(), "application/octet-stream"],
    [m4a(), "audio/mpeg"],
    [m4a(), "audio/mp4\r\ntext/plain"],
    [m4a(), "audio/caf"],
    [caf(), "audio/m4a"],
    [m4a(1, "vide"), "audio/mp4"],
    [m4a(121), "audio/mp4"],
    [m4a(0), "audio/mp4"],
    [m4a().subarray(0, -1), "audio/mp4"],
    [oversized, "audio/mp4"],
    [Buffer.alloc(60), "audio/mp4"],
    [badLength, "audio/x-caf"],
    [caf().subarray(0, 52), "audio/caf"],
  ];
  for (const [bytes, mime] of inputs)
    expect(await transcribeVoice(bytes, mime)).toBeUndefined();
  expect(spawn).not.toHaveBeenCalled();
  expect(network).not.toHaveBeenCalled();
});

it("normalizes CAF chunks for bounded pipe-only conversion and sends a PCM WAV", async () => {
  const child = converter();
  const pending = transcribeVoice(caf(), "audio/x-caf");
  expect(spawn).toHaveBeenCalledTimes(1);
  const [command, args, options] = spawn.mock.calls[0];
  expect(command).toBe("/opt/homebrew/bin/ffmpeg");
  expect(args.join(" ")).toContain("-protocol_whitelist pipe");
  expect(args.join(" ")).toContain("-f caf -i pipe:0");
  expect(args.at(-1)).toBe("pipe:1");
  expect(options.stdio).toEqual(["pipe", "pipe", "ignore"]);
  expect(options.shell).toBeFalsy();
  expect(options.timeout).toBeLessThanOrEqual(4000);
  expect(options.env).not.toHaveProperty("OPENAI_API_KEY");
  const stream: Buffer = child.stdin.read();
  expect(stream.includes("private metadata")).toBe(false);
  expect(stream.includes("free")).toBe(false);
  expect(stream.indexOf("pakt")).toBeLessThan(stream.indexOf("data"));
  expect(network).not.toHaveBeenCalled();
  child.stdout.write(Buffer.alloc(32000, 1));
  child.emit("close", 0);
  expect(await pending).toBe("Water the plants!");
  const body = network.mock.calls[0][1]?.body as FormData;
  const file = body.get("file") as File;
  expect(file.name).toBe("note.wav");
  expect(file.type).toBe("audio/wav");
  const wav = Buffer.from(await file.arrayBuffer());
  expect(wav.toString("ascii", 0, 4)).toBe("RIFF");
  expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
  expect(wav.readUInt32LE(24)).toBe(16000);
  expect(wav.readUInt32LE(40)).toBe(32000);
});

it("never uploads CAF bytes when the converter is unavailable, fails or emits too much data", async () => {
  installed.mockReturnValue(false);
  expect(await transcribeVoice(caf(), "audio/caf")).toBeUndefined();
  expect(spawn).not.toHaveBeenCalled();
  installed.mockReturnValue(true);
  const child = converter();
  const failure = transcribeVoice(caf(), "audio/caf");
  child.emit("error", Error("private error"));
  expect(await failure).toBeUndefined();
  const other = converter();
  const large = transcribeVoice(caf(), "audio/caf");
  other.stdout.write(Buffer.alloc(120 * 32000 + 1));
  expect(await large).toBeUndefined();
  expect(other.kill).toHaveBeenCalledWith("SIGKILL");
  expect(network).not.toHaveBeenCalled();
});

it.each([
  null,
  {},
  [],
  { text: 4 },
  { text: "   " },
  { text: "…" },
  { text: "hello\nother" },
  { text: "a\u202eb" },
  { text: "a\0b" },
  { text: "a".repeat(1001) },
])(
  "rejects unsafe or empty transcript %# without truncation",
  async (payload) => {
    network.mockResolvedValueOnce(Response.json(payload));
    expect(await transcribeVoice(m4a(), "audio/m4a")).toBeUndefined();
  },
);

it("does not log provider errors or retry", async () => {
  const logs = [
    vi.spyOn(console, "log"),
    vi.spyOn(console, "warn"),
    vi.spyOn(console, "error"),
  ];
  try {
    network
      .mockRejectedValueOnce(Error("private details"))
      .mockResolvedValueOnce(
        Response.json({ text: "private" }, { status: 429 }),
      )
      .mockResolvedValueOnce(new Response("private non-JSON"));
    for (let i = 0; i < 3; i++)
      expect(await transcribeVoice(m4a(), "audio/mp4")).toBeUndefined();
    expect(network).toHaveBeenCalledTimes(3);
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  } finally {
    for (const log of logs) log.mockRestore();
  }
});

it("aborts a stalled transcription at the deadline", async () => {
  vi.useFakeTimers();
  network.mockImplementationOnce(
    (_, init) =>
      new Promise((_, reject) => {
        init!.signal!.addEventListener("abort", () => reject(Error("aborted")));
      }),
  );
  const pending = transcribeVoice(m4a(), "audio/mp4");
  await vi.advanceTimersByTimeAsync(12_000);
  expect(await pending).toBeUndefined();
  expect(network).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
});
