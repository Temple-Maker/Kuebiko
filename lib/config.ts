// All configuration lives here. Every value comes from the environment (see .env.example).
import { astraModel } from "./autonomy/planner-settings.mjs";

const num = (v: string | undefined, d: number) =>
  v ? (Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0) : d;
const bool = (v: string | undefined) => v === "1" || v === "true";

export const config = {
  notte: {
    apiKey: process.env.NOTTE_API_KEY ?? "",
    // Mobile viewport so the live view fits a phone. Keep the iframe aspect ratio in sync (see lib/notte.ts).
    viewport: {
      width: num(process.env.NOTTE_VIEWPORT_WIDTH, 430),
      height: num(process.env.NOTTE_VIEWPORT_HEIGHT, 655),
    },
    // Optional sticky exit location, saved on the profile (PUT /profiles/{id}/session-config).
    proxyCountry: process.env.NOTTE_PROXY_COUNTRY || undefined,
    proxyCity: process.env.NOTTE_PROXY_CITY || undefined,
  },
  llm: {
    provider: process.env.LLM_PROVIDER ?? "openai",
    // Keep the standalone Mini benchmark comparable with its historical runs.
    model: process.env.LLM_MODEL ??
      (process.env.KUEBIKO_EVAL === "1" ? "gpt-5.4-mini" : astraModel),
  },
  trust: {
    maxPerPaymentUsd: num(process.env.MAX_PER_PAYMENT_USD, 100),
    maxDailyUsd: num(process.env.MAX_DAILY_USD, 200),
    // Comma-separated payee allowlist. Empty = any payee (still needs approval).
    allowedPayees: (process.env.ALLOWED_PAYEES ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    approvalTimeoutSec: num(process.env.APPROVAL_TIMEOUT_SEC, 300),
  },
  photon: {
    apiKey: process.env.PHOTON_API_KEY ?? "",
    projectId: process.env.PHOTON_PROJECT_ID ?? "",
    webhookSecret: process.env.PHOTON_WEBHOOK_SECRET ?? "",
    // Space (conversation) the agent reports to. Set after the first inbound message, or by hand.
    spaceId: process.env.PHOTON_SPACE_ID ?? "",
    mock: bool(process.env.PHOTON_MOCK) || !process.env.PHOTON_API_KEY,
  },
  primitive: {
    apiKey: process.env.PRIMITIVE_API_KEY ?? "",
    webhookSecret: process.env.PRIMITIVE_WEBHOOK_SECRET ?? "",
    from: process.env.PRIMITIVE_FROM ?? "",
    notifyTo: process.env.NOTIFY_EMAIL ?? "",
    mock: bool(process.env.PRIMITIVE_MOCK) || !process.env.PRIMITIVE_API_KEY,
  },
  traceroot: {
    enabled:
      Boolean(process.env.TRACEROOT_API_KEY) &&
      process.env.TRACEROOT_ENABLED !== "false",
  },
  appUrl: process.env.APP_URL ?? "http://localhost:3000",
  dataDir: process.env.DATA_DIR ?? ".data",
};
