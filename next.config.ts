import type { NextConfig } from "next";

const config: NextConfig = {
  // Keep server-only SDKs out of the client bundle.
  serverExternalPackages: ["@traceroot-ai/traceroot", "notte-sdk", "playwright-core"],
  // Don't write AGENTS.md into the repo on `next dev`.
  agentRules: false,
  experimental: { agentUpgrade: false },
};

export default config;
