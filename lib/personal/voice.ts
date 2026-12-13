import { spawn } from "node:child_process";
import { existsSync } from "node:fs";

// Short, single-track iMessage notes only. Never take a URL or filename from
// the sender. A transcript is untrusted input, never evidence of approval.
const maxBytes = 5 * 1024 * 1024;
const maxSeconds = 120;
const endpoint = "https://api.openai.com/v1/audio/transcriptions";

// Reject mixed/video MP4s and check the audio duration before upload.
function boxes(bytes: Buffer) {
  const result: { type: string; body: Buffer }[] = [];
  for (let pos = 0; pos < bytes.length; ) {
    if (pos + 8 > bytes.length || result.length >= 128) return [];
    const type = bytes.toString("latin1", pos + 4, pos + 8);
    const size = bytes.readUInt32BE(pos);
    const header = size === 1 ? 16 : 8;
    const length = size === 1 ? Number(bytes.readBigUInt64BE(pos + 8)) : size;
    if (length < header || pos + length > bytes.length) return [];
    result.push({ type, body: bytes.subarray(pos + header, pos + length) });
    pos += length;
  }
  return result;
}

function isM4a(bytes: Buffer) {
  const file = boxes(bytes);
  if (
    file[0]?.type !== "ftyp" ||
    file[0].body.length < 8 ||
    !["M4A ", "isom", "iso2", "mp41", "mp42"].includes(
      file[0].body.toString("latin1", 0, 4),
    ) ||
    !file.some((b) => b.type === "mdat" && b.body.length > 0)
  )
    return false;
  function one(list: ReturnType<typeof boxes>, type: string) {
    const matches = list.filter((b) => b.type === type);
    return matches.length === 1 ? matches[0].body : Buffer.alloc(0);
  }
  const track = one(boxes(one(file, "moov")), "trak");
  const media = boxes(one(boxes(track), "mdia"));
  if (one(media, "hdlr").toString("latin1", 8, 12) !== "soun") return false;
  const header = one(media, "mdhd");
  if (header[0] !== 0 && header[0] !== 1) return false;
  const scale = header.readUInt32BE(header[0] ? 20 : 12);
  const duration = header[0]
    ? Number(header.readBigUInt64BE(24))
    : header.readUInt32BE(16);
  return duration > 0 && duration <= scale * maxSeconds;
}

// Apple CAF files can contain large seek-only padding and a packet table
// after the audio. Keep the decoder inputs in pipe order, dropping metadata.
function cafStream(bytes: Buffer) {
  if (
    bytes.toString("latin1", 0, 4) !== "caff" ||
    bytes.readUInt32BE(4) !== 0x10000 ||
    bytes.toString("latin1", 8, 12) !== "desc"
  )
    return;
  const chunks = new Map<string, Buffer>();
  let count = 0;
  for (let pos = 8; pos < bytes.length; ) {
    if (++count > 128 || pos + 12 > bytes.length) return;
    const type = bytes.toString("latin1", pos, pos + 4);
    const size = Number(bytes.readBigInt64BE(pos + 4));
    if (size < 0 || pos + 12 + size > bytes.length) return;
    const end = pos + 12 + size;
    if (["desc", "kuki", "pakt", "data"].includes(type)) {
      if (chunks.has(type)) return;
      chunks.set(type, bytes.subarray(pos, end));
    }
    pos = end;
  }
  const desc = chunks.get("desc"),
    data = chunks.get("data");
  if (
    desc?.length !== 44 ||
    !data ||
    data.length <= 16 ||
    !["opus", "lpcm", "aac ", "alac", "ima4"].includes(
      desc.toString("latin1", 20, 24),
    ) ||
    ![1, 2].includes(desc.readUInt32BE(36))
  )
    return;
  const rate = desc.readDoubleBE(12);
  if (!(rate >= 8_000 && rate <= 96_000)) return;
  return Buffer.concat([
    bytes.subarray(0, 8),
    desc,
    chunks.get("kuki") ?? Buffer.alloc(0),
    chunks.get("pakt") ?? Buffer.alloc(0),
    data,
  ]);
}

// Fixed local executable and pipe-only, forced-format conversion. No files,
// inherited credentials, shell interpolation, network protocols or stderr.
async function cafToWav(input: Buffer, signal: AbortSignal) {
  const brew = "/opt/homebrew/bin/ffmpeg";
  const command = [brew, "/usr/local/bin/ffmpeg", "/usr/bin/ffmpeg"].find(
    (path) => existsSync(path),
  );
  if (!command) return;
  const pcm = await new Promise<Buffer | undefined>((resolve) => {
    const child = spawn(
      command,
      [
        "-nostdin",
        "-loglevel",
        "error",
        "-xerror",
        "-max_alloc",
        "16777216",
        "-protocol_whitelist",
        "pipe",
        "-threads",
        "1",
        "-f",
        "caf",
        "-i",
        "pipe:0",
        "-map",
        "0:a:0",
        "-map_metadata",
        "-1",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "pcm_s16le",
        "-f",
        "s16le",
        "pipe:1",
      ],
      {
        stdio: ["pipe", "pipe", "ignore"],
        signal,
        timeout: 4000,
        killSignal: "SIGKILL",
        // Homebrew ffmpeg linked to libx265.216 may outlive its opt symlink.
        env: {
          NODE_ENV: "production",
          ...(command === brew
            ? {
                DYLD_FALLBACK_LIBRARY_PATH: "/opt/homebrew/Cellar/x265/4.2/lib",
              }
            : {}),
        },
      },
    );
    const output: Buffer[] = [];
    let length = 0;
    function stop() {
      child.kill("SIGKILL");
      resolve(undefined);
    }
    child.once("error", () => resolve(undefined));
    child.stdin.once("error", stop);
    child.stdout.once("error", stop);
    child.stdout.on("data", (block: Buffer) => {
      length += block.length;
      if (length > maxSeconds * 32_000) return stop();
      output.push(block);
    });
    child.once("close", (code) =>
      resolve(
        code === 0 && length && !(length % 2)
          ? Buffer.concat(output)
          : undefined,
      ),
    );
    child.stdin.end(input);
  });
  if (!pcm) return;
  // Give the unseekable PCM output an exact mono 16 kHz WAV header.
  const wav = Buffer.alloc(44);
  wav.write("RIFF");
  wav.writeUInt32LE(pcm.length + 36, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(16000, 24);
  wav.writeUInt32LE(32000, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([wav, pcm]);
}

export async function transcribeVoice(
  bytes: Uint8Array,
  type: string,
): Promise<string | undefined> {
  const key = process.env.OPENAI_API_KEY?.trim();
  if (
    !key ||
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength < 52 ||
    bytes.byteLength > maxBytes ||
    typeof type !== "string" ||
    /[\r\n]/.test(type)
  )
    return;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  try {
    const mime = type.split(";", 1)[0].trim().toLowerCase();
    const input = Buffer.from(bytes);
    const form = new FormData();
    if (["audio/mp4", "audio/m4a", "audio/x-m4a"].includes(mime)) {
      if (!isM4a(input)) return;
      form.set("file", new Blob([input], { type: "audio/mp4" }), "note.m4a");
    } else if (["audio/caf", "audio/x-caf"].includes(mime)) {
      const stream = cafStream(input);
      const wav = stream && (await cafToWav(stream, controller.signal));
      if (!wav || controller.signal.aborted) return;
      form.set("file", new Blob([wav], { type: "audio/wav" }), "note.wav");
    } else return;
    form.set("model", "gpt-transcribe");
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { Authorization: "Bearer " + key },
      body: form,
      redirect: "error",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!response.ok) return;
    const result: unknown = await response.json();
    if (
      !result ||
      typeof result !== "object" ||
      !("text" in result) ||
      typeof result.text !== "string" ||
      controller.signal.aborted ||
      /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(result.text)
    )
      return;
    const transcript = result.text.trim();
    if (transcript.length <= 1000 && /[\p{L}\p{N}]/u.test(transcript))
      return transcript;
  } catch {
    // Provider errors may contain private data. Fail closed without retry.
    return;
  } finally {
    clearTimeout(timeout);
  }
}
