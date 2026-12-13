import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { beforeEach, expect, it, vi } from "vitest";
import { GET, POST } from "@/app/clinic/route";
import { clinic } from "@/lib/accounts";
import {
  availableSlots,
  reviewLines,
  serviceLabel,
  validNotes,
} from "@/lib/care/clinic";
import { booking, form, type CareRequest } from "@/lib/care/types";
import { careHash, reviewCare } from "@/lib/care/workflow";
import { config } from "@/lib/config";
import mail from "@/lib/family/mail.json";
import { demo } from "@/lib/portal/fixture";
import { id, now, read, update, type Approval, type Run } from "@/lib/store";

beforeEach(() => {
  const old = config.dataDir;
  const temp = mkdtempSync(path.join(tmpdir(), "clinic-test-"));
  config.dataDir = temp;
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2027-03-12T18:00:00Z"));
  const welcome = mail.find((m) => m.id === "family")!;
  update((db) => {
    db.families.me = {
      facts: {
        people: { key: "people", text: welcome.body, source: welcome.id },
      },
      sources: [welcome],
      history: [],
    };
  });
  return () => {
    vi.useRealTimers();
    config.dataDir = old;
    rmSync(temp, { recursive: true, force: true });
  };
});

const url = "https://clinic.example/clinic?";
const get = (query: string, cookie = "") =>
  GET(new NextRequest(url + query, { headers: { cookie } }));
const post = (
  step: string,
  cookie: string,
  fields: Record<string, string> | URLSearchParams,
) =>
  POST(
    new NextRequest(url + "step=" + step, {
      method: "POST",
      headers: { cookie },
      body: new URLSearchParams(fields),
    }),
  );
const cookieOf = (r: Response) => r.headers.get("set-cookie")!.split(";")[0];
const login = { email: demo.email, password: demo.password };
function start(
  kind: CareRequest["kind"] = "intake",
  detail = "Speech therapy visit",
) {
  const care: CareRequest = {
    kind,
    child: "Maya Bell",
    parent: demo.card_holder_name,
    email: demo.email,
    detail,
    ...(kind === "book" ? { slot: availableSlots(read())[0] } : {}),
  };
  const run = {
    id: id("run"),
    userId: "me",
    choreId: kind === "book" ? booking : form,
    startedAt: now(),
    steps: [],
    ticket: randomBytes(20).toString("hex"),
    status: "running",
    care,
  } satisfies Run;
  update((db) => db.runs.push(run));
  return run;
}
type TestRun = ReturnType<typeof start>;
async function signIn(run: TestRun) {
  const page = get("ticket=" + run.ticket);
  const menu = await post("login", cookieOf(page), login);
  expect(menu.status).toBe(200);
  return cookieOf(menu);
}
function details({ care }: TestRun) {
  const { slot, ...rest } = care;
  return new URLSearchParams({ ...rest, ...(slot ? { slot: slot.id } : {}) });
}
async function review(run: TestRun, session?: string) {
  const cookie = session ?? (await signIn(run));
  const response = await post("review", cookie, details(run));
  expect(response.status).toBe(200);
  const html = await response.text();
  const proof = html.match(/name="proof" value="([a-f0-9]{64})"/)?.[1];
  expect(proof).toBeTruthy();
  return {
    html,
    cookie,
    proof: proof!,
    confirm: () => post("confirm", cookie, { proof: proof! }),
  };
}
function approve(run: TestRun, overrides: Partial<Approval> = {}) {
  update((db) =>
    db.approvals.push({
      id: id("apr"),
      runId: run.id,
      payee: clinic,
      action: run.care.kind,
      careHash: careHash(run.care),
      amountUsd: 0,
      reason: "Test",
      status: "approved",
      createdAt: now(),
      used: true,
      usedAt: now(),
      expiresAt: new Date(Date.now() + 60000).toISOString(),
      ...overrides,
    }),
  );
}

it("offers seven Pacific weekdays with both times across daylight-saving changes", () => {
  const slots = availableSlots(read(), new Date("2027-03-12T07:30:00Z")); // Thursday evening in LA
  expect(slots).toHaveLength(14);
  expect(slots.slice(0, 4).map((s) => s.start)).toEqual([
    "2027-03-12T17:30:00.000Z",
    "2027-03-12T22:30:00.000Z",
    "2027-03-15T16:30:00.000Z",
    "2027-03-15T21:30:00.000Z",
  ]);
  expect(slots[2].label).toBe("Mon, Mar 15 at 9:30 AM Pacific");
  expect(slots[3].label).toBe("Mon, Mar 15 at 2:30 PM Pacific");
  expect(new Set(slots.map((s) => s.id)).size).toBe(14);
  const fall = availableSlots(read(), new Date("2027-11-05T18:00:00Z"));
  expect(fall[0].start).toBe("2027-11-08T17:30:00.000Z");
  expect(fall.every((s) => !/^S/.test(s.label))).toBe(true);
});

it("requires a current ticket and synthetic login, exchanges it once, and never changes state on GET", async () => {
  const run = start();
  const initial = read();
  expect(get("").status).toBe(403);
  expect(get("ticket=unknown").status).toBe(403);
  const page = get("ticket=" + run.ticket);
  expect(page.headers.get("set-cookie")).toMatch(
    /HttpOnly.*Path=\/clinic.*Secure/,
  );
  expect(page.headers.get("cache-control")).toContain("no-store");
  expect(await page.text()).not.toContain(run.ticket);
  const ticket = cookieOf(page);
  expect(get("step=intake", ticket).status).toBe(403);
  expect(read()).toEqual(initial);
  expect(
    (await post("login", ticket, { ...login, password: "incorrect" })).status,
  ).toBe(401);
  const menu = await post("login", ticket, login);
  const html = await menu.text();
  for (const kind of ["intake", "records", "book"] as const)
    expect(html).toContain(
      `href="/clinic?step=${kind}">${serviceLabel(kind)}</a>`,
    );
  const signed = read();
  expect(get("ticket=" + run.ticket).status).toBe(403);
  expect((await post("login", ticket, login)).status).toBe(403);
  expect(get("step=book", cookieOf(menu)).status).toBe(200);
  expect(read()).toEqual(signed);
});

it.each(["book", "intake", "records"] as const)(
  "reviews and submits %s once, only after approval",
  async (kind) => {
    const run = start(kind);
    const cookie = await signIn(run);
    const page = await get("step=" + kind, cookie).text();
    for (const label of ["Child name", "Parent name", "Email address", "Notes"])
      expect(page).toContain(">" + label + "</label>");
    expect(page).not.toContain(run.care.child);
    expect(page).not.toContain(run.care.detail);
    expect(page).toContain(">Review details</button>");
    expect(page.match(/<(?:input|textarea)\b[^>]*\brequired\b/g)).toHaveLength(
      kind === "book" ? 18 : 4,
    );
    if (kind === "book") {
      for (const slot of availableSlots(read()))
        expect(page).toContain(">" + slot.label + "</label>");
      expect(page).not.toMatch(/<input[^>]* checked/);
    }
    const { html, confirm } = await review(run, cookie);
    const label = kind === "book" ? "Confirm booking" : "Submit form";
    expect(html.match(/<button/g)).toHaveLength(1);
    expect(html).toContain(">" + label + "</button>");
    const summary = html.match(/<div class="summary">([\s\S]*?)<\/div>/)![1];
    const rows = Array.from(summary.matchAll(/<p>([^<]+)<\/p>/g), (m) => m[1]);
    expect(rows).toEqual(reviewLines(run.care));
    expect(
      reviewCare(
        {
          text: rows.join("\n"),
          controls: [
            { ref: "f0", type: "submit", label, filled: false, checked: false },
          ],
        },
        run.care,
      ).amountUsd,
    ).toBe(0);
    expect((await confirm()).ok).toBe(false);
    expect(read().runs[0].careReceipt).toBeUndefined();
    approve(run);
    const receipt = await confirm();
    expect(receipt.status).toBe(200);
    const saved = read().runs[0];
    expect(saved.ticket).toBeUndefined();
    expect(saved.careReceipt?.kind).toBe(kind);
    expect(saved.careReceipt?.slot).toEqual(run.care.slot);
    expect(await receipt.text()).toContain(saved.careReceipt!.ref);
    expect((await confirm()).ok).toBe(false);
    expect(read().runs[0]).toEqual(saved);
  },
);

it("rejects altered, missing, duplicate and extra fields, including the selected time", async () => {
  const run = start("book");
  const cookie = await signIn(run);
  for (const name of details(run).keys()) {
    const fields = details(run);
    fields.set(name, name === "slot" ? availableSlots(read())[1].id : "other");
    expect((await post("review", cookie, fields)).ok).toBe(false);
  }
  const data = details(run);
  data.append("child", run.care.child);
  expect((await post("review", cookie, data)).ok).toBe(false);
  data.delete("child");
  expect((await post("review", cookie, data)).ok).toBe(false);
  const { proof } = await review(run, cookie);
  approve(run);
  expect((await post("confirm", cookie, { proof, fee: "50" })).ok).toBe(false);
  expect((await post("confirm", cookie, { proof: "0".repeat(64) })).ok).toBe(
    false,
  );
  expect(read().runs[0].careReceipt).toBeUndefined();
});

it("escapes printable text and rejects ambiguous notes", async () => {
  for (const bad of [
    " ",
    "a\nb",
    "a\t",
    "a\u0000",
    "a\u2028",
    "a\u202e",
    "email@example.test",
    "$ 5",
    "a".repeat(181),
  ])
    expect(validNotes(bad)).toBe(false);
  const note = 'Résumé & <b>"Maya"</b>';
  const { html } = await review(start("records", note));
  expect(html).not.toContain(note);
  expect(html).toContain("Résumé &amp; &lt;b&gt;&quot;Maya&quot;&lt;/b&gt;");
});

it("rejects unrelated, stale or unused approvals at the point of submission", async () => {
  const run = start();
  const { confirm } = await review(run);
  const invalid: Partial<Approval>[] = [
    { used: false },
    { usedAt: undefined },
    { status: "denied" },
    { payee: "Other clinic" },
    { runId: "other" },
    { action: "records" },
    { amountUsd: 1 },
    { careHash: "changed" },
    { expiresAt: now() },
    { expiresAt: "invalid" },
  ];
  for (const patch of invalid) approve(run, patch);
  expect((await confirm()).ok).toBe(false);
  expect(read().runs[0].careReceipt).toBeUndefined();
});

it("rejects an approval that expires between use and the final clinic POST", async () => {
  const run = start("book");
  const { confirm } = await review(run);
  approve(run);
  vi.advanceTimersByTime(60_000);
  expect((await confirm()).ok).toBe(false);
  expect(availableSlots(read())).toContainEqual(run.care.slot);
  expect(read().runs[0].careReceipt).toBeUndefined();
});

it("requires the synthetic family's saved record even after a valid review", async () => {
  const run = start("records");
  const { confirm } = await review(run);
  approve(run);
  update((db) => {
    delete db.families.me;
  });
  expect((await confirm()).ok).toBe(false);
  expect(read().runs[0].careReceipt).toBeUndefined();
});

it("invalidates a review when the run, identity or request changes", async () => {
  const run = start();
  const { confirm } = await review(run);
  approve(run);
  const before = read().runs[0];
  const changes: Partial<Run>[] = [
    { status: "waiting_approval" },
    { status: "failed" },
    { endedAt: now() },
    { cancelRequested: true },
    { userId: "other" },
    { choreId: booking },
    { scenario: 1 },
    { care: { ...run.care, detail: "A different request" } },
  ];
  for (const change of changes) {
    update((db) => {
      db.runs[0] = { ...before, ...change };
    });
    expect((await confirm()).ok).toBe(false);
    expect(read().runs[0].careReceipt).toBeUndefined();
  }
  update((db) => {
    db.runs[0] = before;
  });
  vi.advanceTimersByTime(20 * 60 * 1000);
  approve(run);
  expect((await confirm()).ok).toBe(false);
});

it.each(["book", "intake"] as const)(
  "commits only one of two competing %s reviews",
  async (kind) => {
    const a = start(kind),
      b = start(kind);
    const first = await review(a),
      second = await review(b);
    approve(a);
    approve(b);
    expect(
      (await post("confirm", first.cookie, { proof: second.proof })).ok,
    ).toBe(false);
    const results = await Promise.all([first.confirm(), second.confirm()]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    const db = read();
    expect(db.runs.filter((r) => r.careReceipt)).toHaveLength(1);
    if (kind === "book")
      expect(availableSlots(db).some((s) => s.id === a.care.slot!.id)).toBe(
        false,
      );
  },
);
