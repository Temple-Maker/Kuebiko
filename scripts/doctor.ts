// Inspect configuration without starting a session, messaging anyone or printing secrets.
import { existsSync } from "node:fs";
import { mode } from "@/lib/agent/billing";
import { config } from "@/lib/config";
import { read } from "@/lib/store";
import { lookupAccount } from "@/lib/accounts";

const db = read();
const chrome = mode() === "chrome";
const modelRequired = !chrome || process.env.CHROME_MODEL === "1";
const paused = process.env.NOTTE_PAUSED === "1";
const line = (state: string, name: string, note = "") =>
  console.log(state.padEnd(7), name, note);
let browserOK = false;
if (chrome) {
  const path =
    process.env.CHROME_PATH ||
    (process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : "/usr/bin/chromium");
  browserOK = existsSync(path);
  line(
    browserOK ? "ok" : "missing",
    "Chrome",
    browserOK ? "local browser" : "set CHROME_PATH",
  );
} else if (!paused && config.notte.apiKey) {
  const r = await fetch("https://api.notte.cc/profiles?page_size=1", {
    headers: { Authorization: "Bearer " + config.notte.apiKey },
    signal: AbortSignal.timeout(5000),
  }).catch(() => undefined);
  browserOK = Boolean(r?.ok && config.appUrl.startsWith("https://"));
}
line(
  paused ? "paused" : chrome ? "off" : browserOK ? "ok" : "missing",
  "Notte",
  !chrome && !paused && !browserOK
    ? "check NOTTE_API_KEY and HTTPS APP_URL"
    : "",
);
const key =
  config.llm.provider === "anthropic"
    ? process.env.ANTHROPIC_API_KEY
    : (process.env.LLM_BASE_URL && process.env.LLM_API_KEY) ||
      process.env.OPENAI_API_KEY;
line(
  !modelRequired ? "offline" : key ? "set" : "missing",
  "Browser planner",
  modelRequired ? config.llm.model : "uses form labels",
);
const account = lookupAccount("therapy");
line(
  account ? "ok" : "missing",
  "Family record",
  account
    ? Object.keys(db.families.me.facts).length + " current facts"
    : "run npm run seed",
);
line(
  config.traceroot.enabled ? "set" : "local",
  "traceroot",
  config.traceroot.enabled ? "export configured" : "using local steps",
);
const paired =
  (config.photon.spaceId || db.photonSpace?.spaceId) &&
  (process.env.PHOTON_SENDER_ID || db.photonSpace?.senderId);
line(
  config.photon.mock
    ? "mock"
    : !config.photon.webhookSecret
      ? "missing"
      : paired
        ? "paired"
        : "waiting",
  "Photon",
  !config.photon.mock && !paired ? "pair a test iMessage space" : "",
);
line(config.primitive.mock ? "mock" : "set", "Primitive");
line(
  config.appUrl.startsWith("https:") && !process.env.APP_TOKEN
    ? "warning"
    : "ok",
  "Application",
  process.env.APP_TOKEN ? "access token configured" : "use only on localhost",
);
line(
  "limits",
  "USD",
  config.trust.maxPerPaymentUsd +
    " per payment, " +
    config.trust.maxDailyUsd +
    " per day",
);
if (!browserOK || (modelRequired && !key) || !account) process.exitCode = 1;
