# Kuebiko build log

All times are Pacific on 13 December 2026. This demo uses only synthetic data.

## 11:20 · Phase 0

Created public RyanZWhalen/kuebiko on a fresh branch, separate from the pre-existing private remote. Kept the workspace Apache license. The starter at 2ad430b contained no separate license. Installed its lockfile, passed 38 tests and typecheck. Doctor reported missing Notte, OpenAI and traceroot credentials and mock messaging. The unmodified example stopped at “Set NOTTE_API_KEY”. No live trace. Next up are local smol isolation and signed messaging checks while keys are pending.

## 11:22 · Phase 1

Installed smolvm 1.41.1 and Notte CLI 0.0.96. Original launcher failed with “tty[@]: unbound variable” on macOS Bash. Fixed argument handling and staged only source files, keeping .env and .git outside the mount. An ephemeral Linux ARM64 guest saw a nonempty substituted placeholder, fetched registry.npmjs.org (200) and rejected example.com (ENOTFOUND). The example ran inside smol to “Set NOTTE_API_KEY”. Photon Beta uses a pinned synthetic conversation and signed, deduplicated events. Signed fixture delivery and a mock reply work. No physical phone, cloud browser, model or exported trace verified. Next is the Bright Steps portal, with a local browser fallback for offline testing.

## 11:27 · Phase 2

Built the server-rendered portal, saved account lookup, free-text chat, a constrained browser planner, a Notte adapter with a synthetic vault, and local Chrome fallback. A real Chrome run from the chat API with both traps on stopped at $45, waited for yes, then verified PAY-D808D3A7. A separate duplicate dispute also reached approval. The local browser uses test fixtures and a label-based planner, with redacted live snapshots. No selectors specific to the portal are scripted. No live credentials yet. Deployment will use a protected production server after the mail endpoints are secured. Next is the sourced family record.
