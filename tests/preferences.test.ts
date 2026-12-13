import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/api/preferences/route";
import { config } from "@/lib/config";

const origin = "https://florence.example";
// A reverse proxy can give the app an internal URL and a public Origin.
const url = "http://localhost:3000/api/preferences";
const token = "private-test-cookie";
const cookie = "app_token=" + token;
const empty = { name: "", email: "", phone: "", preferences: "" };
const profile = {
  name: "Alex Lane",
  email: "alex@example.org",
  phone: "+14155550123",
  preferences: "Weekdays after 3 pm",
};
const file = () => path.join(config.dataDir, "preferences.json");
const read = () => GET(new Request(url, { headers: { cookie } }));
function post(value: unknown, headers: Record<string, string> = {}) {
  return POST(
    new Request(url, {
      method: "POST",
      headers: { cookie, origin, "content-type": "application/json", ...headers },
      body: typeof value === "string" ? value : JSON.stringify(value),
    }),
  );
}

beforeEach(() => {
  const saved = { dataDir: config.dataDir, appUrl: config.appUrl };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-preferences-"));
  config.dataDir = dir;
  config.appUrl = origin;
  vi.stubEnv("APP_TOKEN", token);
  const network = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", network);
  return () => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    Object.assign(config, saved);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

it("round-trips a private profile, replaces it atomically and clears it", async () => {
  expect(await (await read()).json()).toEqual(empty);
  expect(fs.existsSync(file())).toBe(false);
  const padded = Object.fromEntries(
    Object.entries(profile).map(([key, value]) => [key, " " + value + " "]),
  );
  const saved = await post(padded, {
    "content-type": "application/json; charset=utf-8",
  });
  expect(saved.status).toBe(200);
  expect(saved.headers.get("cache-control")).toContain("no-store");
  expect(await saved.json()).toEqual(profile);
  expect(JSON.parse(fs.readFileSync(file(), "utf8"))).toEqual(profile);
  const first = fs.statSync(file());
  expect(first.mode & 0o777).toBe(0o600);
  const loaded = await read();
  expect(loaded.headers.get("cache-control")).toContain("no-store");
  expect(await loaded.json()).toEqual(profile);

  const { name, email } = profile;
  expect((await post({ name, email })).status).toBe(200);
  expect(fs.statSync(file()).ino).not.toBe(first.ino);
  expect(fs.statSync(file()).mode & 0o777).toBe(0o600);
  expect(await (await read()).json()).toEqual({ ...empty, name, email });
  const cleared = await post({ clear: true });
  expect(cleared.status).toBe(200);
  expect(await cleared.json()).toEqual(empty);
  expect(fs.readdirSync(config.dataDir)).toEqual([]);
  expect(await (await read()).json()).toEqual(empty);
});

it("requires a configured token and its exact cookie for both methods", async () => {
  await post(profile);
  for (const [configured, session] of [
    [token, ""],
    [token, "app_token=other"],
    [token, "other=" + token],
    [undefined, cookie],
    ["  ", cookie],
  ] as const) {
    vi.stubEnv("APP_TOKEN", configured);
    const request = new Request(url + "?token=" + token, {
      headers: { cookie: session },
    });
    const denied = await GET(request);
    expect(denied.status).toBe(401);
    expect(await denied.text()).not.toContain(profile.email);
    expect((await post({ clear: true }, { cookie: session })).status).toBe(401);
  }
  expect(JSON.parse(fs.readFileSync(file(), "utf8"))).toEqual(profile);
});

it("rejects cross-origin and non-JSON writes, including clear", async () => {
  await post(profile);
  for (const source of ["", "null", origin + ".invalid", "http://florence.example"]) {
    expect((await post({ clear: true }, { origin: source })).status).toBe(403);
  }
  const noOrigin = new Request(url, {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ clear: true }),
  });
  expect((await POST(noOrigin)).status).toBe(403);
  const crossSite = await post({ clear: true }, { "sec-fetch-site": "cross-site" });
  expect(crossSite.status).toBe(403);
  for (const type of ["text/plain", "application/jsonp"]) {
    expect((await post(profile, { "content-type": type })).status).toBe(415);
  }
  expect(await (await read()).json()).toEqual(profile);
});

it("preserves the previous record on malformed JSON or invalid fields", async () => {
  await post(profile);
  const before = fs.readFileSync(file(), "utf8");
  for (const invalid of [
    "{",
    { ...profile, name: "  " },
    { ...profile, email: "invalid" },
    { ...profile, phone: "call me" },
    { ...profile, preferences: "a".repeat(501) },
    { ...profile, extra: "unexpected" },
    { ...profile, clear: true },
  ]) {
    const response = await post(invalid);
    expect(response.status).toBe(400);
    expect(await response.text()).not.toContain(profile.email);
    expect(fs.readFileSync(file(), "utf8")).toBe(before);
  }
});

it("cleans up private temporary data if replacement fails", async () => {
  fs.mkdirSync(file());
  const response = await post(profile);
  expect(response.status).toBe(500);
  expect(await response.text()).not.toContain(profile.email);
  expect(fs.readdirSync(config.dataDir)).toEqual(["preferences.json"]);
  expect(fs.statSync(file()).isDirectory()).toBe(true);
});

it("does not disclose or overwrite a damaged file on read", async () => {
  const privateText = "damaged " + profile.email;
  fs.writeFileSync(file(), privateText, { mode: 0o600 });
  const response = await read();
  expect(response.status).toBe(500);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(await response.text()).not.toContain(profile.email);
  expect(fs.readFileSync(file(), "utf8")).toBe(privateText);
});
