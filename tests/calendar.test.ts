import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { GET } from "@/app/api/calendar/route";
import { clinic } from "@/lib/accounts";
import { booking } from "@/lib/care/types";
import { careHash } from "@/lib/care/workflow";
import { config } from "@/lib/config";
import { handleCalendarText as chat } from "@/lib/personal/calendar";
import { read, update, type DB, type Run } from "@/lib/store";
import { proxy } from "../proxy";

const origin = "https://florence.example";
const token = "private-cookie";
const session = "app_token=" + token;
const start = "2026-12-14T17:30:00.000Z";
const label = "Mon, Dec 14 at 9:30 AM Pacific";
const when = (s: number) =>
  new Date(Date.UTC(2026, 11, 12, 8, 0, s)).toISOString();

function book(db: DB, id = "private-run", time = start, display = label) {
  const slot = { id: "slot", label: display, start: time };
  const care = {
    kind: "book" as const,
    slot,
    child: "Maya Bell",
    parent: "Alex Bell",
    detail: "Private notes\r\nATTENDEE:mailto:private@example.test",
    email: "private@example.test",
  };
  const ref = "APT-1234AB5678";
  const summary = `Booked ${care.child} for ${display}. Confirmation ${ref}.`;
  const run: Run = {
    id,
    userId: "me",
    choreId: booking,
    scenario: db.scenarios.me,
    status: "succeeded",
    startedAt: when(1),
    endedAt: when(10),
    care,
    careReceipt: { kind: "book", slot, ref, at: when(8) },
    summary,
    steps: ["review", "asked", "approved", "verified"].map((tool, i) => ({
      tool,
      input: null,
      output: i === 3 ? summary : "",
      at: when([2, 4, 6, 9][i]),
    })),
  };
  db.runs.push(run);
  db.approvals.push({
    id: "decision-" + id,
    runId: id,
    payee: clinic,
    action: "book",
    amountUsd: 0,
    careHash: careHash(care),
    reason: "Appointment",
    status: "approved",
    used: true,
    createdAt: when(3),
    decidedAt: when(5),
    usedAt: when(7),
    expiresAt: when(30),
  });
}

beforeEach(() => {
  const saved = {
    dataDir: config.dataDir,
    appUrl: config.appUrl,
    primitive: config.primitive,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-calendar-"));
  config.dataDir = dir;
  config.primitive = { ...saved.primitive, mock: true, from: "" };
  config.appUrl = `https://user:password@florence.example/home?token=${token}#private`;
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

const link = () => chat("export appointment")!.split("\n").at(-1)!;
const request = (url: string, cookie = session) =>
  new NextRequest(url, { headers: { cookie } });

it("exports a stable start-only event without exposing the receipt or personal details", async () => {
  update(book);
  const before = read();
  const reply = chat("Add my booking to my calendar")!;
  expect(reply).toContain(label);
  expect(reply).toMatch(/only the start time/i);
  expect(reply).toMatch(/save or import/i);
  const url = link();
  expect(reply.endsWith("\n" + url)).toBe(true);
  expect(chat("Could you please export my appointment?")).toBe(reply);
  expect(url).toMatch(
    /^https:\/\/florence\.example\/api\/calendar\?event=[\w-]{43}$/,
  );
  const id = new URL(url).searchParams.get("event");
  expect(proxy(request(url)).status).toBe(200);
  const response = GET(request(url));
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe(
    "text/calendar; charset=utf-8",
  );
  expect(response.headers.get("content-disposition")).toBe(
    'attachment; filename="appointment.ics"',
  );
  expect(response.headers.get("cache-control")).toContain("no-store");
  const file = await response.text();
  expect(file.split("\r\n")).toEqual([
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Kuebiko//Florence//EN",
    "BEGIN:VEVENT",
    `UID:${id}@kuebiko.example`,
    "DTSTAMP:20261212T080008Z",
    "DTSTART:20261214T173000Z",
    "SUMMARY:Bright Steps test appointment",
    "END:VEVENT",
    "END:VCALENDAR",
    "",
  ]);
  expect(reply + file).not.toMatch(
    /Maya|Alex|Bell|private|password|APT-|token=|ATTENDEE|DTEND|DURATION/,
  );
  expect(await GET(request(url)).text()).toBe(file);
  expect(read()).toEqual(before);
});

it("uses the recorded UTC instant across Pacific daylight saving time", async () => {
  update((db) =>
    book(
      db,
      "spring",
      "2027-03-15T16:30:00.000Z",
      "Mon, Mar 15 at 9:30 AM Pacific",
    ),
  );
  expect(await GET(request(link())).text()).toContain(
    "DTSTART:20270315T163000Z\r\n",
  );
});

it("requires the app cookie at the proxy and route, even for a valid event", () => {
  update(book);
  const url = link();
  for (const cookie of ["", "app_token=other", "other=" + token]) {
    expect(proxy(request(url, cookie)).status).toBe(401);
    expect(GET(request(url, cookie)).status).toBe(401);
  }
  expect(GET(request(url + "&token=" + token, "")).status).toBe(401);
  vi.stubEnv("APP_TOKEN", undefined);
  expect(GET(request(url)).status).toBe(401);
  expect(chat("export appointment")).not.toContain("http");
});

it("does not send a link to an invalid app origin or disclose a damaged ledger", async () => {
  update(book);
  const url = link();
  for (const origin of ["not a URL", "file:///private", "javascript:private"]) {
    config.appUrl = origin;
    expect(chat("export appointment")).not.toMatch(/private|\/api\/calendar/);
  }
  config.appUrl = origin;
  fs.writeFileSync(path.join(config.dataDir, "db.json"), "private text");
  expect(chat("export appointment")).toMatch(/couldn’t verify/);
  const result = GET(request(url));
  expect(result.status).toBe(404);
  expect(await result.text()).toBe("");
});

it("never substitutes the newest appointment for a stale or invalid link", () => {
  update(book);
  const url = link();
  for (const invalid of [
    origin + "/api/calendar",
    url + "&event=other",
    url + "&token=" + token,
    url.split("=")[0] + "=" + "x".repeat(43),
  ])
    expect(GET(request(invalid)).status).toBe(404);
  update((db) =>
    book(db, "next", "2026-12-15T17:30:00Z", "Tue, Dec 15 at 9:30 AM Pacific"),
  );
  expect(GET(request(url)).status).toBe(404);
  expect(GET(request(link())).status).toBe(200);
});

const invalidate: Record<string, (db: DB) => void> = {
  "a scenario reset": (db) => (db.scenarios.me = 2),
  "another user": (db) => (db.runs[0].userId = "other"),
  "an unconsumed approval": (db) => (db.approvals[0].used = false),
  "a second approval": (db) => db.approvals.push(db.approvals[0]),
  "a changed receipt": (db) => (db.runs[0].careReceipt!.slot!.start = when(4)),
  "a failed run": (db) => (db.runs[0].status = "failed"),
  "a pending choice": (db) =>
    (db.careDialog = { id: "new", at: when(11), stage: "slot" }),
};

it.each(Object.entries(invalidate))(
  "rechecks the booking after %s",
  (_, change) => {
    update(book);
    const url = link();
    update(change);
    expect(chat("export appointment")).not.toContain("http");
    expect(GET(request(url)).status).toBe(404);
  },
);

it.each([
  "invalid",
  "2026-12-14T17:30:00",
  "2026-12-14T17:30:01.000Z",
  "2026-12-14T16:30:00.000Z",
  "2026-12-14T17:30:00.000Z\r\nSUMMARY:other",
  "2027-02-30T17:30:00.000Z",
])("refuses an invalid or inconsistent slot %s", (time) => {
  update((db) => book(db, "tampered", time));
  expect(chat("export appointment")).not.toContain("http");
});

it("leaves other commands alone and handles an empty ledger", () => {
  for (const text of [
    "yes",
    "no",
    "help",
    "book an appointment",
    "email my booking confirmation",
    "don't add my booking to my calendar",
    "what’s on my calendar?",
    "add task call Sam",
  ])
    expect(chat(text)).toBeUndefined();
  expect(chat("export appointment")).toMatch(/couldn’t verify/);
  expect(fs.readdirSync(config.dataDir)).toEqual([]);
});

it("asks before choosing between real and test receipts, including a short web answer", async () => {
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("OPENAI_API_KEY", "offline");
  vi.stubEnv(
    "KUEBIKO_CAL_EVENT",
    JSON.stringify({
      alias: "Coach",
      eventTypeId: 42,
      free: true,
      attendeeEmail: "me@example.org",
    }),
  );
  fs.writeFileSync(
    path.join(config.dataDir, "cal-confirmation.json"),
    JSON.stringify({
      uid: "cal-private",
      status: "accepted",
      start: "2026-12-14T18:00:00Z",
      length: 30,
      price: 0,
    }),
  );
  update(book);
  const { POST } = await import("@/app/api/chat/route");
  async function ask(text: string, webMailId?: string) {
    const response = await POST(
      new Request(origin + "/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, webMailId }),
      }),
    );
    return (await response.json()).reply as string;
  }
  const question = await ask("Add my appointment to my calendar");
  expect(question).toContain("Which booking should I export");
  expect(question).not.toContain("https://");
  const real = await ask("Cal.com");
  expect(real).toContain("Coach");
  expect(await GET(request(real.split("\n").at(-1)!)).text()).toContain(
    "SUMMARY:Cal.com",
  );
  expect(await ask("Export my appointment")).toBe(question);
  const clinic = await ask("Bright Steps");
  expect(clinic).toContain("test booking");
  expect(await GET(request(clinic.split("\n").at(-1)!)).text()).toContain(
    "SUMMARY:Bright Steps",
  );
  expect(await ask("Email my booking confirmation")).toContain(
    "Which booking should I email",
  );
  expect(await ask("Cal.com")).toContain("paired phone");
  expect(await ask("Email my booking confirmation")).toContain(
    "Which booking should I email",
  );
  expect(await ask("Bright Steps")).toContain("Bright Steps test appointment");
  const { GET: state } = await import("@/app/api/state/route");
  const current = async () => (await (await state()).json()).messages.at(-1).id;
  expect(await ask("discard email", await current())).toContain("discarded");
  const shortcut = await ask("Email my Bright Steps booking confirmation");
  expect(shortcut).toContain("Bright Steps test appointment");
  expect(shortcut).toContain("local test inbox");
  expect(shortcut).toContain("Type “send email”");
  expect(shortcut).not.toMatch(/Cal\.com|Coach|me@example\.org/);
  expect(await ask("send email", await current())).toContain(
    "Saved in the local test inbox",
  );
  expect(await ask("Read email 1")).toContain("Bright Steps test appointment");
});
