// Inspect configuration without starting a session, messaging anyone or printing secrets.
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { testInbox } from "@/lib/adapters/primitive";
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
const missing = (...names: string[]) =>
  names.filter((name) => !process.env[name]);

// Mirror smol/run.sh without executing the selected binary.
function hasSmolvm() {
  const binary = process.env.SMOLVM || "smolvm";
  const paths = binary.includes("/")
    ? [binary]
    : (process.env.PATH || "").split(delimiter).map((dir) => join(dir, binary));
  if (!process.env.SMOLVM) paths.push(join(homedir(), ".local/bin/smolvm"));
  return paths.some((path) => {
    try {
      accessSync(path, constants.X_OK);
      return statSync(path).isFile();
    } catch {
      return false;
    }
  });
}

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
  line(
    paused ? "paused" : "off",
    "Notte",
    process.env.BROWSER_MODE ? "Chrome selected" : "Chrome fallback selected",
  );
} else if (paused) {
  line("paused", "Notte", "BROWSER_MODE requires Notte");
} else {
  const needs = missing("NOTTE_API_KEY");
  if (!config.appUrl.startsWith("https://")) needs.push("APP_URL (HTTPS)");
  const profile =
    config.notte.apiKey &&
    (await fetch("https://api.notte.cc/profiles?page_size=1", {
      headers: { Authorization: "Bearer " + config.notte.apiKey },
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined));
  browserOK = Boolean(profile && profile.ok && !needs.length);
  if (needs.length) line("missing", "Notte", needs.join(", "));
  else line(browserOK ? "ok" : "failed", "Notte", "profile check");
}

const isolated =
  process.env.USE_SMOL === "1" || (!chrome && process.env.USE_SMOL !== "0");
if (isolated) {
  const found = hasSmolvm();
  line(
    found ? "ok" : "missing",
    "smolvm",
    found ? "guest executable found" : "SMOLVM or PATH",
  );
} else line("off", "smolvm", "host worker selected");

const plannerKeys =
  config.llm.provider === "anthropic"
    ? ["ANTHROPIC_API_KEY"]
    : process.env.LLM_BASE_URL
      ? ["LLM_API_KEY", "OPENAI_API_KEY"]
      : ["OPENAI_API_KEY"];
const key = plannerKeys.some((name) => process.env[name]);
line(
  !modelRequired ? "offline" : key ? "set" : "missing",
  "Browser planner",
  !modelRequired
    ? "uses form labels"
    : key
      ? "key configured"
      : plannerKeys.join(" or "),
);
const account =
  URL.canParse("/portal", config.appUrl) && lookupAccount("therapy");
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
  config.traceroot.enabled ? "key configured" : "using local steps",
);
const space = config.photon.spaceId || db.photonSpace?.spaceId;
const paired =
  space && (process.env.PHOTON_SENDER_ID || db.photonSpace?.senderId);
const photonNeeds = missing("PHOTON_PROJECT_ID", "PHOTON_WEBHOOK_SECRET");
if (!space && !process.env.PHOTON_PAIR_CODE)
  photonNeeds.push("PHOTON_PAIR_CODE");
if (config.photon.mock) line("mock", "Photon");
else if (photonNeeds.length) line("missing", "Photon", photonNeeds.join(", "));
else if (paired) line("paired", "Photon", "conversation configured");
else line("waiting", "Photon", "pair a test iMessage space");

const inbox = testInbox();
const mailNeeds = missing(
  "PRIMITIVE_API_KEY",
  "PRIMITIVE_FROM",
  "PRIMITIVE_WEBHOOK_SECRET",
);
const localOnly = ["1", "true"].includes(process.env.PRIMITIVE_MOCK || "");
if (inbox?.mode === "primitive")
  line("set", "Primitive", "managed test inbox configured");
else if (localOnly || mailNeeds.length === 3)
  line("local", "Primitive", "local test inbox");
else
  line(
    "missing",
    "Primitive",
    (mailNeeds.length
      ? mailNeeds.join(", ")
      : "PRIMITIVE_FROM (managed address)") +
      (inbox ? " (local test inbox)" : ""),
  );

const active = db.runs.filter(
  (run) =>
    !run.endedAt &&
    (run.status === "running" || run.status === "waiting_approval"),
);
const pending = db.approvals.filter((a) => a.status === "pending");
const current = pending.filter(
  (a) =>
    !a.used &&
    Date.parse(a.expiresAt) > Date.now() &&
    active.some(
      (run) =>
        run.id === a.runId &&
        run.status === "waiting_approval" &&
        !run.cancelRequested,
    ),
);
line(active.length ? "active" : "idle", "Browser runs", String(active.length));
line(
  current.length ? "pending" : pending.length ? "stale" : "none",
  "Approvals",
  `${current.length} pending, ${pending.length - current.length} stale`,
);

line(
  config.appUrl.startsWith("https:") && !process.env.APP_TOKEN
    ? "warning"
    : "ok",
  "Application",
  process.env.APP_TOKEN
    ? "access token configured"
    : config.appUrl.startsWith("https:")
      ? "APP_TOKEN"
      : "use only on localhost",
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
