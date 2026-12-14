import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/state/route";
import { photonParts } from "@/lib/adapters/photon-links";
import { config } from "@/lib/config";
import { read, update, type Message } from "@/lib/store";
import { proxy } from "../proxy";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup }));
const app = "https://home.example.org";
const intro = "Web research · The museum opens on Saturdays.";
const museum = "https://museum.example.org/visit";
const hours = "https://city.example.org/hours?year=2026";

beforeEach(() => {
  const { dataDir, appUrl, photon } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "citation-fields-"));
  config.dataDir = dir;
  config.appUrl = app;
  config.photon = { ...photon, mock: true };
  const offline = vi.fn().mockRejectedValue(Error("offline"));
  vi.stubGlobal("fetch", offline);
  lookup.mockReset().mockRejectedValue(Error("offline"));
  vi.stubEnv("APP_TOKEN", "test-cookie");
  return () => {
    Object.assign(config, { dataDir, appUrl, photon });
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    fs.rmSync(dir, { recursive: true, force: true });
    expect(lookup).not.toHaveBeenCalled();
    expect(offline).not.toHaveBeenCalled();
  };
});

function log(text: string, fields: Partial<Message> = {}) {
  const row: Message = {
    id: randomUUID(),
    direction: "out",
    channel: "console",
    at: new Date().toISOString(),
    text,
    ...fields,
  };
  update((db) => db.messages.push(row));
  return row;
}

async function state() {
  const before = read();
  const response = await GET();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(read()).toEqual(before);
  return response.json();
}

it("keeps approved query links verbatim and reserves chips for query-free public sources", async () => {
  const search = "https://CITY.example.org/search?q=natural%20history&sort=recent&page=2";
  log([intro, hours].join("\n"));
  log([intro, museum, search, hours, museum].join("\n"));
  const { messages } = await state();
  expect(messages[0].researchLinks).toEqual([hours]);
  expect(messages[0].researchSources).toEqual([]);
  expect(messages[1].researchLinks).toEqual([museum, search, hours]);
  expect(messages[1].researchSources).toEqual([museum]);
});

it("recognizes actual standalone Photon source parts without exposing provider IDs", async () => {
  const parts = photonParts(intro + "\n" + museum, "private-message", app);
  for (const { key, text } of parts)
    log(text, { channel: "photon", id: key, providerId: "provider-private" });
  const { messages } = await state();
  expect(messages[0].researchSources ?? []).toEqual([]);
  expect(messages[1].researchSources).toEqual([museum]);
  expect(messages[1].researchLinks).toEqual([museum]);
  expect(messages[1].id).toBe(
    createHash("sha256").update(parts[1].key).digest("hex").slice(0, 24),
  );
  expect(JSON.stringify(messages)).not.toMatch(
    /private-message|provider-private|source-/,
  );
});

it.each([
  app + "/news",
  "https://news.home.example.org/visit",
  "https://viewer.notte.cc/public",
  "https://app.traceroot.ai/news",
  "https://cal.com/schedule",
  "https://docs.google.com/document/d/x",
  "https://drive.google.com/file/d/x",
  "https://forms.gle/example",
  "https://bit.ly/abc",
  "https://127.0.0.1/news",
  "https://internal.local/news",
  "https://name:pass@city.example.org/hours",
  "https://city.example.org/approval/x",
  "https://city.example.org/APPROVE/x",
  "https://city.example.org/watch/x",
  "https://city.example.org/private/x",
  "https://city.example.org/portal",
  "https://city.example.org/visit.ics",
  "https://city.example.org/api/calendar",
  "https://city.example.org/%77atch/x",
  "https://city.example.org/%2577atch/x",
  "https://city.example.org/info%2F%61pi%2Fcalendar",
  "https://city.example.org/%2561pproval/x",
  "https://city.example.org/%ZZ",
])(
  "keeps private hosts and routes out of both citation fields even with a query (%s)",
  async (base) => {
    log([intro, base + "?year=2026"].join("\n"));
    log([intro, base].join("\n"));
    const { messages } = await state();
    for (const message of messages) {
      expect(message.researchLinks ?? []).toEqual([]);
      expect(message.researchSources ?? []).toEqual([]);
    }
  },
);

it.each([
  "watch=abc",
  "%77atch=abc",
  "year=2026&%2561pproval=abc",
  "ACTIVITY=abc",
  "traceId=abc",
  "run_id=123",
  "token=abc",
  "%2574oken=abc",
  "access_token=abc",
  "next=%252Fwatch%252Fabc",
  "redirect=https%3A%2F%2Fhome.example.org",
  "q=%E0%A4",
])(
  "rejects a private or malformed query without interrupting state polling (%s)",
  async (query) => {
    log(intro + "\n" + museum + "?" + query);
    log(intro + "\n" + hours);
    const { messages } = await state();
    expect(messages[0].researchLinks ?? []).toEqual([]);
    expect(messages[0].researchSources ?? []).toEqual([]);
    expect(messages[1].researchLinks).toEqual([hours]);
  },
);

it("does not promote quoted, incoming, malformed or overlong citation lists", async () => {
  log(intro + "\n" + hours, { direction: "in" });
  log("A draft\n" + hours);
  log("Web research · \n" + hours);
  log(intro + " Visit " + museum + "\n" + hours);
  log(intro + "\n" + hours + "\nMore follows");
  log(intro + "\n" + museum + "\n" + app + "/watch/abc?year=2026");
  log([intro, museum, hours, hours, museum, hours, museum, hours].join("\n"));
  log(museum + "\n" + hours, { id: "source-" + "a".repeat(64) + "-1" });
  log(museum, { id: "source-" + "a".repeat(64) + "-7" });
  for (const message of (await state()).messages) {
    expect(message.researchLinks ?? []).toEqual([]);
    expect(message.researchSources ?? []).toEqual([]);
  }
});

it("preserves the app gate, Photon status and private message exclusions", async () => {
  const url = app + "/api/state";
  expect(proxy(new NextRequest(url)).status).toBe(401);
  const req = new NextRequest(url, { headers: { cookie: "app_token=test-cookie" } });
  expect(proxy(req).status).toBe(200);
  for (const privateKind of ["location", "media", "reaction", "artifact"] as const)
    log(intro + "\n" + hours, { privateKind });
  log("Contact inbox · private information");
  log("Private mail", { channel: "email" });
  log("Visible", { replyTo: "internal-id", reactionSource: "webhook" });
  const result = await state();
  expect(result.photon).toBe(false);
  expect(result.messages).toHaveLength(1);
  expect(result.messages[0].text).toBe("Visible");
  expect(JSON.stringify(result)).not.toMatch(/internal-id|webhook|test-cookie/);
  config.photon = { ...config.photon, mock: false, spaceId: "offline" };
  expect((await state()).photon).toBe(true);
});

it("screens every member of a six-citation group, including the last two", async () => {
  const urls = Array.from({ length: 6 }, (_, i) => "https://museum.example.org/site-" + (i + 1));
  log([intro, ...urls].join("\n"));
  log([intro, ...urls.slice(0, 5), app + "/watch/private"].join("\n"));
  log(urls[5], { id: "source-" + "a".repeat(64) + "-6" });
  const { messages } = await state();
  expect(messages[0].researchLinks).toEqual(urls);
  expect(messages[1].researchLinks ?? []).toEqual([]);
  expect(messages[2].researchLinks).toEqual([urls[5]]);
});
