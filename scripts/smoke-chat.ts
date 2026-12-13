// Two isolated, local, synthetic conversations through the production chat API.
// Chrome only. No Notte session, Photon send, or real account.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import net from "node:net";

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-chat-"));
const socket = net.createServer();
await new Promise<void>((resolve) => socket.listen(0, "127.0.0.1", resolve));
const port = (socket.address() as net.AddressInfo).port;
await new Promise((resolve) => socket.close(resolve));
const origin = "http://127.0.0.1:" + port;
const isolated = process.argv.includes("--smol");
const ai = process.argv.includes("--model");
if (ai && !process.env.OPENAI_API_KEY)
  throw Error("Model requested without a key.");
Object.assign(process.env, {
    KUEBIKO_RICH_MESSAGES:"0",KUEBIKO_MEDIA:"0",KUEBIKO_AUTONOMY:"0",KUEBIKO_REMINDERS:"0",KUEBIKO_WEB_TASKS:"0",KUEBIKO_DIRECT_EMAIL:"0",
    KUEBIKO_WEB_SEARCH:"0",KUEBIKO_CAL_EVENT:"",KUEBIKO_CONTACTS:"",KUEBIKO_SITES:"",KUEBIKO_SCHEDULES:"",PRIMITIVE_ENDPOINT_ID:"",
  APP_URL: origin,
  DATA_DIR: temp,
  APP_TOKEN: "",
  BROWSER_MODE: "chrome",
  NOTTE_PAUSED: "1",
  NOTTE_API_KEY: "",
  TRACEROOT_ENABLED: "false",
  TRACEROOT_API_KEY: "",
  PHOTON_API_KEY: "",
  PHOTON_MOCK: "1",
  PHOTON_WEBHOOK_SECRET: "",
  PRIMITIVE_API_KEY: "",
  PRIMITIVE_MOCK: "1",
  PHOTON_PAIR_CODE: "",
  FAMILY_OFFLINE: "1",
  USE_SMOL: isolated ? "1" : "0",
  CHROME_MODEL: ai ? "1" : "0",
  OPENAI_API_KEY: ai ? process.env.OPENAI_API_KEY : "",
  PORTAL_TRAP: "both",
});
const { ingest } = await import("../lib/family/record");
const { read } = await import("../lib/store");
const { default: samples } = await import("../lib/family/mail.json", {
  with: { type: "json" },
});
for (const m of samples) await ingest(m, "me", false);
const server = spawn(
  process.execPath,
  [
    "node_modules/next/dist/bin/next",
    "start",
    "-H",
    "127.0.0.1",
    "-p",
    String(port),
  ],
  { stdio: "ignore" },
);
const state = async () => (await fetch(origin + "/api/state")).json();
async function send(text: string, approvalId?: string) {
  const r = await fetch(origin + "/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, approvalId }),
  });
  assert.equal(r.status, 200);
  return (await r.json()).reply as string;
}
async function until(status: string) {
  for (let i = 0; i < 460; i++) {
    const s = await state();
    const r = s.runs[0];
    if (r?.status === "failed")
      throw Error(JSON.stringify({ error: r.error, events: r.events }));
    if (r?.status === status) return s;
    await wait(500);
  }
  throw Error("Timed out waiting for " + status);
}
try {
  for (let i = 0; ; i++) {
    if (
      await fetch(origin + "/portal")
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    if (i > 80) throw Error("Run npm run build first.");
    await wait(100);
  }
  for (let n = 1; n <= 2; n++) {
    if (n > 1) assert.match(await send("start new demo"), /fresh statement/);
    assert.match(await send("what do I owe?"), /45.00/);
    assert.match(
      await send("Can you pay Maya’s therapy bill?"),
      /Bright Steps/,
    );
    const s = await until("waiting_approval");
    assert.ok(s.approvalId);
    assert.match(s.messages.at(-1).text, /45\.00.*Bright Steps.*4242/);
    const view = await fetch(s.runs[0].viewerUrl);
    assert.equal(view.status, 200);
    assert.equal(read().runs.at(-1)?.receipt, undefined);
    assert.match(await send("yes", s.approvalId), /Thanks/);
    const finished = await until("succeeded");
    const r = finished.runs[0];
    assert.equal(r.receipt.amount, 45);
    assert.equal(r.receipt.autopay, false);
    assert.equal(r.receipt.invoice, "BS-104");
    assert.ok((await send("what did you do?")).includes(r.receipt.ref));
    assert.ok((await send("pay Maya’s therapy bill")).includes(r.receipt.ref));
    assert.equal(finished.limits.spent, 45 * n);
    const run = read().runs.at(-1)!;
    console.log({
      n,
      isolated,
      mode: run.mode,
      events: run.steps.length,
      ref: r.receipt.ref,
      model: run.modelUsed,
      estimatedUsd: run.modelUsd,
    });
    await wait(1200);
  }
} finally {
  server.kill();
  fs.rmSync(temp, { recursive: true, force: true });
}
