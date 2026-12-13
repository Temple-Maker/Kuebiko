import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/artifacts/[id]/route";
import { saveArtifact } from "@/lib/artifacts/storage";
import { config } from "@/lib/config";

const original = config.dataDir;
const token = "synthetic-cookie";
const session = "app_token=" + token;
const pdf = Buffer.from("%PDF-1.7\n% Private title\n%%EOF\n");
const day = 24 * 60 * 60 * 1000;
const limit = 2 * 1024 * 1024;
let dir: string;

beforeEach(() => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "artifact-test-"));
  config.dataDir = tmp;
  dir = path.join(config.dataDir, "artifacts");
  vi.stubEnv("APP_TOKEN", token);
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Offline");
    }),
  );
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-01-02T12:00:00Z"));
  return () => {
    config.dataDir = original;
    fs.rmSync(tmp, { recursive: true, force: true });
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  };
});

function get(id: string, cookie = session, query = "") {
  const request = new Request(
    "https://app.example/api/artifacts/" + encodeURIComponent(id) + query,
    {
      headers: cookie ? { cookie } : {},
    },
  );
  return GET(request, { params: Promise.resolve({ id }) });
}

function privateHeaders(response: Response) {
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(JSON.stringify([...response.headers])).not.toMatch(
    /synthetic-cookie|Private title|[0-9a-f]{32}/,
  );
}

it.each([
  ["onepager", "one-page.pdf"],
  ["brief", "brief.pdf"],
] as const)("serves an exact private %s PDF as a generic attachment", async (kind, name) => {
  const id = saveArtifact(new Uint8Array(pdf), kind);
  expect(id).toMatch(/^[a-f0-9]{32}$/);
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
  expect(fs.statSync(path.join(dir, fs.readdirSync(dir)[0])).mode & 0o777).toBe(0o600);
  expect(saveArtifact(pdf, kind)).not.toBe(id);
  const response = await get(id);
  expect(response.status).toBe(200);
  privateHeaders(response);
  expect(response.headers.get("content-type")).toBe("application/pdf");
  expect(response.headers.get("content-disposition")).toBe('attachment; filename="' + name + '"');
  expect(Buffer.from(await response.arrayBuffer())).toEqual(pdf);
  expect(fetch).not.toHaveBeenCalled();
});

it("requires a configured cookie even without the proxy and never accepts URL credentials", async () => {
  const id = saveArtifact(pdf, "brief");
  for (const response of [
    await get(id, ""),
    await get(id, "app_token=wrong"),
    await get(id, "", "?token=" + token),
    await get("missing", ""),
  ]) {
    expect(response.status).toBe(401);
    expect(await response.text()).toBe("");
    privateHeaders(response);
  }
  expect((await get(id, session, "?token=" + token)).status).toBe(404);
  for (const value of [undefined, "", "  "]) {
    vi.stubEnv("APP_TOKEN", value);
    expect((await get(id)).status).toBe(401);
  }
});

it("rejects unknown, malformed and path-like IDs without exposing the storage path", async () => {
  const id = saveArtifact(pdf, "brief");
  for (const invalid of [
    "a".repeat(32),
    "",
    "../" + id,
    id + ".brief.pdf",
    "%2f" + id,
    id + "\n",
    "g".repeat(32),
  ]) {
    const res = await get(invalid);
    expect(res.status).toBe(404);
    privateHeaders(res);
    expect(await res.text()).toBe("");
  }
  expect((await get(id)).status).toBe(200);
});

it("rejects invalid kinds, truncated PDFs and anything over 2 MiB before creating files", async () => {
  const exact = Buffer.alloc(limit, 32);
  exact.write("%PDF-1.7\n");
  exact.write("%%EOF", limit - 5);
  expect(() => saveArtifact(pdf, "../brief" as "brief")).toThrow();
  for (const bad of [
    Buffer.alloc(0),
    Buffer.from("text\n%%EOF"),
    pdf.subarray(0, 15),
    Buffer.concat([exact, Buffer.from("\n")]),
  ]) {
    expect(() => saveArtifact(bad, "brief")).toThrow();
  }
  expect(fs.existsSync(dir)).toBe(false);
  const id = saveArtifact(exact, "onepager");
  expect((await (await get(id)).arrayBuffer()).byteLength).toBe(limit);
});

it("expires exactly at 24 hours, sweeps on authorized reads and saves, and never extends a download", async () => {
  const id = saveArtifact(pdf, "brief");
  vi.setSystemTime(Date.now() + day - 1);
  expect((await get(id)).status).toBe(200);
  const newer = saveArtifact(pdf, "onepager");
  vi.setSystemTime(Date.now() + 1);
  expect((await get(id, "")).status).toBe(401);
  expect(fs.readdirSync(dir)).toHaveLength(2);
  expect((await get(id)).status).toBe(404);
  expect(fs.readdirSync(dir)).toHaveLength(1);
  expect((await get(newer)).status).toBe(200);
  vi.setSystemTime(Date.now() + day);
  const fresh = saveArtifact(pdf, "brief");
  expect(fs.readdirSync(dir)).toHaveLength(1);
  expect((await get(fresh)).status).toBe(200);
  expect((await get(newer)).status).toBe(404);
});

it("retains the newest 20 across both kinds and leaves unrelated files alone", async () => {
  fs.mkdirSync(dir, { mode: 0o700 });
  const unrelated = path.join(dir, "unrelated.pdf");
  fs.writeFileSync(unrelated, "unmanaged");
  const ids = Array.from({ length: 23 }, (_, i) => saveArtifact(pdf, i % 2 ? "brief" : "onepager"));
  expect(fs.readdirSync(dir)).toHaveLength(21);
  expect(fs.readFileSync(unrelated, "utf8")).toBe("unmanaged");
  for (const [index, id] of ids.entries()) {
    expect((await get(id)).status).toBe(index < 3 ? 404 : 200);
  }
});

it("fails closed on corrupted, oversized, non-private and linked files", async () => {
  const id = saveArtifact(pdf, "brief");
  const file = path.join(dir, fs.readdirSync(dir)[0]);
  fs.writeFileSync(file, "not a PDF");
  expect((await get(id)).status).toBe(404);
  fs.truncateSync(file, limit + 1);
  expect((await get(id)).status).toBe(404);
  fs.writeFileSync(file, pdf);
  fs.chmodSync(file, 0o644);
  expect((await get(id)).status).toBe(404);
  fs.chmodSync(file, 0o600);
  const outside = path.join(config.dataDir, "source.pdf");
  fs.linkSync(file, outside);
  expect((await get(id)).status).toBe(404);
  fs.unlinkSync(file);
  fs.symlinkSync(outside, file);
  expect((await get(id)).status).toBe(404);
  expect(fs.readFileSync(outside)).toEqual(pdf);
});

it("refuses a storage directory redirected to another location", async () => {
  const other = fs.mkdtempSync(path.join(config.dataDir, "private-"));
  fs.symlinkSync(other, dir, "dir");
  expect(() => saveArtifact(pdf, "brief")).toThrow();
  expect((await get("a".repeat(32))).status).toBe(404);
  expect(fs.readdirSync(other)).toEqual([]);
});
