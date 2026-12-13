// Live end-to-end test of the Notte path against the production API.
//   npm run test:live
// Needs NOTTE_API_KEY and OPENAI_API_KEY (or another LLM). Uses a throwaway store and profile, and cleans up.
//
//  1. create a profile (one per user)
//  2. login bootstrap session (persist=true, 15 min idle) + embed viewer URL
//  3. load the embed URL at a phone viewport in a local headless Chrome, screenshot it
//  4. "human" logs in: we register a fresh ParaBank demo user over CDP, then stop the session to save the profile
//  5. agent run on the same profile (persist=false): pay a $42.50 demo bill; the script plays the human and approves
//  6. check both sessions are closed, delete the profile, check it is gone
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { chromium } from "playwright-core";

process.env.DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "hb-e2e-"));
process.env.PHOTON_MOCK ??= "1";
process.env.PRIMITIVE_MOCK ??= "1";
const outDir = process.env.E2E_SCREENSHOTS ?? path.resolve("artifacts");
fs.mkdirSync(outDir, { recursive: true });

const { notte, ensureProfile, startLoginSession, stopSession } = await import("@/lib/notte");
const { runChore } = await import("@/lib/agent/run");
const { getChore } = await import("@/lib/agent/chores");
const { read } = await import("@/lib/store");
const { decide } = await import("@/lib/trust/approvals");

const ok = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok  ${msg}`);
};
const chromePath = process.env.CHROME_PATH ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : undefined);
const userId = `e2e-${Date.now().toString(36)}`;
const chore = getChore("pay-electric-bill");
let profileId: string | undefined;

try {
  console.log("1. profile");
  profileId = await ensureProfile(userId);
  ok(profileId.startsWith("notte-profile-"), `created ${profileId}`);
  ok((await ensureProfile(userId)) === profileId, "second call reuses the stored id");
  const cfg = await notte().profiles.sessionConfigGet(profileId);
  ok(cfg.session_config?.viewport_width === 430 && cfg.session_config?.viewport_height === 655, "session-config saved on profile (430x655)");

  console.log("2. login bootstrap");
  const login = await startLoginSession(profileId, "https://parabank.parasoft.com/parabank/register.htm");
  ok(login.viewerUrl.includes("mode=embed-minimal&interactive=1"), "embed viewer URL");
  const status = await notte().sessions.status(login.sessionId);
  ok(status.idle_timeout_minutes === 15, "idle timeout 15 min for the human");
  ok(status.viewport_width === 430 && status.viewport_height === 655, "mobile viewport 430x655");

  console.log("3. live view on a phone (iPhone-sized, devicePixelRatio 3), then take over by touch");
  // Same embed as app/page.tsx, including the high-DPR zoom workaround. Served over http (not about:blank).
  const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="margin:0;padding:16px;font-family:-apple-system,system-ui"><p>Log in below</p>
<div style="aspect-ratio:430/655;overflow:hidden;border-radius:14px"><iframe src="${login.viewerUrl.replace(/"/g, "&quot;")}"
 style="border:0;display:block;width:${100 * 3}%;aspect-ratio:430/655;zoom:${1 / 3}"></iframe></div></body>`;
  const server = http.createServer((_, res) => res.end(html)).listen(0);
  const port = (server.address() as { port: number }).port;
  const viewerBrowser = await chromium.launch({ executablePath: chromePath, headless: true });
  const phone = await viewerBrowser.newPage({ viewport: { width: 393, height: 852 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  await phone.goto(`http://localhost:${port}/`);
  await phone.waitForTimeout(8000);
  const viewerShot = path.join(outDir, "1-login-viewer-mobile.png");
  await phone.screenshot({ path: viewerShot });
  ok(fs.statSync(viewerShot).size > 50_000, `screenshot ${viewerShot}`);
  // Take over by touch. Known Notte issue: inside an <iframe> on a high-DPR screen, touch input is lost
  // (mouse works). The app offers "Open full screen", which loads the viewer top-level; that path takes touch.
  const status0 = await notte().sessions.status(login.sessionId);
  const cdp0 = await chromium.connectOverCDP(status0.cdp_url!);
  const remote = cdp0.contexts()[0].pages()[0];
  const field = (await remote.locator('input[name="username"]').boundingBox())!;
  const full = await viewerBrowser.newPage({ viewport: { width: 430, height: 655 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
  await full.goto(login.viewerUrl);
  await full.waitForTimeout(7000);
  const canvas = (await full.frames().find((f) => f.url().includes("inspector"))!.locator("canvas").first().boundingBox())!;
  const k = canvas.width / 430;
  const tap = { x: canvas.x + (field.x + field.width / 2) * k, y: canvas.y + (field.y + field.height / 2) * k };
  await full.touchscreen.tap(tap.x, tap.y); // interactive=1: first tap activates the viewer
  await full.waitForTimeout(500);
  await full.touchscreen.tap(tap.x, tap.y);
  await full.waitForTimeout(500);
  await full.keyboard.type("Phone", { delay: 80 });
  await full.waitForTimeout(1500);
  await full.screenshot({ path: path.join(outDir, "1b-takeover-fullscreen-mobile.png") });
  const typed = await remote.inputValue('input[name="username"]');
  ok(typed.includes("Phone"), `typed into the remote browser by touch from a phone-sized screen (got "${typed}")`);
  await remote.fill('input[name="username"]', "");
  await cdp0.close().catch(() => {});
  server.close();

  console.log("4. human logs in (simulated over CDP)");
  const cdp = await chromium.connectOverCDP(status.cdp_url!);
  const page = cdp.contexts()[0].pages()[0];
  const username = `hb${Date.now().toString(36)}`;
  const fields: Record<string, string> = {
    "customer.firstName": "Hack", "customer.lastName": "Athon", "customer.address.street": "1 Market St",
    "customer.address.city": "San Francisco", "customer.address.state": "CA", "customer.address.zipCode": "94105",
    "customer.phoneNumber": "4155550000", "customer.ssn": "000-00-0000", "customer.username": username,
    "customer.password": "Demo-pass-123", repeatedPassword: "Demo-pass-123",
  };
  for (const [name, value] of Object.entries(fields)) await page.fill(`[name="${name}"]`, value);
  await page.click('input[value="Register"]');
  await page.waitForSelector("text=Your account was created successfully", { timeout: 30_000 });
  await phone.screenshot({ path: path.join(outDir, "2-logged-in-mobile.png") });
  await viewerBrowser.close();
  await cdp.close().catch(() => {});
  await stopSession(login.sessionId);
  ok(true, `registered demo user ${username}; stopped session (persist=true saves the profile)`);
  await new Promise((r) => setTimeout(r, 3000));
  const saved = await notte().profiles.get(profileId);
  ok(saved.persisted_domains?.some((d: string) => d.includes("parabank")), `profile has ${saved.persisted_domains?.join(", ")}`);

  console.log("5. agent run (the script plays the human approver)");
  const approver = setInterval(() => {
    for (const a of read().approvals.filter((x) => x.status === "pending")) {
      console.log(`  ..  approval requested: $${a.amountUsd} to ${a.payee} — approving as the test human`);
      decide(a.id, true, "e2e");
    }
  }, 500);
  const run = await runChore(chore.id, { userId, onStart: (r) => console.log(`  ..  run ${r.id} session ${r.sessionId}`) });
  clearInterval(approver);
  console.log(`  ..  ${run.steps.length} steps: ${run.steps.map((s) => s.tool + (s.blocked ? "(blocked)" : "")).join(" → ")}`);
  console.log(`  ..  summary: ${run.summary ?? run.error}`);
  if (run.status !== "succeeded") console.log(JSON.stringify(run.steps.slice(-5), null, 1).slice(0, 4000));
  ok(run.status === "succeeded", "chore succeeded and the final page confirms the payment");
  const approvals = read().approvals.filter((a) => a.runId === run.id);
  ok(approvals.some((a) => a.status === "approved" && a.used), "payment went through an approved, single-use approval");

  console.log("6. cleanup");
  ok((await notte().sessions.status(login.sessionId)).status === "closed", "login session closed");
  ok((await notte().sessions.status(run.sessionId!)).status === "closed", "agent session closed");
} finally {
  if (profileId) {
    await notte().profiles.delete(profileId);
    const gone = await notte().profiles.get(profileId).then(() => false, () => true);
    ok(gone, `profile ${profileId} deleted`);
  }
}
console.log("\nE2E PASSED");
process.exit(0);
