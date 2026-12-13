import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";

const hidden = "synthetic-private-value";
const managed = {
  PRIMITIVE_API_KEY: hidden,
  PRIMITIVE_FROM: hidden + "@pilot.primitive.email",
  PRIMITIVE_WEBHOOK_SECRET: hidden,
};
let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-doctor-"));
  fs.mkdirSync(path.join(home, "bin"));
  return () => fs.rmSync(home, { recursive: true, force: true });
});

// Load fresh config for each CLI invocation. Keep credentials, browser checks
// and storage isolated without starting a new Node process for every case.
async function doctor(
  env: Record<string, string> = {},
  {
    exit = 0,
    profile = false,
    db = {},
  }: { exit?: number; profile?: boolean; db?: object } = {},
) {
  const url = env.APP_URL || "https://pilot.invalid";
  const saved = {
    families: {
      me: {
        facts: {
          therapy: {
            payee: "Bright Steps Pediatric Therapy",
            portal: new URL("/portal", url).href,
            vault: "bright-steps-demo",
          },
        },
      },
    },
    ...db,
  };
  fs.writeFileSync(path.join(home, "db.json"), JSON.stringify(saved));
  vi.resetModules();
  const priorExit = process.exitCode;
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const request = vi.fn(
    async (_url: string) => new Response(null, { status: 200 }),
  );
  try {
    for (const name of Object.keys(process.env)) {
      if (
        /^(?:NOTTE_|BROWSER_|CHROME_|LLM_|OPENAI_|ANTHROPIC_|TRACEROOT_|PHOTON_|PRIMITIVE_|USE_SMOL$|SMOLVM$)/.test(
          name,
        )
      )
        vi.stubEnv(name, undefined);
    }
    for (const [name, value] of Object.entries({
      HOME: home,
      PATH: path.join(home, "bin"),
      DATA_DIR: home,
      APP_URL: url,
      APP_TOKEN: hidden,
      CHROME_PATH: process.execPath,
      LLM_MODEL: hidden,
      ...env,
    }))
      vi.stubEnv(name, value);
    vi.stubGlobal("fetch", request);
    process.exitCode = 0;
    await import("../scripts/doctor");
    expect(process.exitCode).toBe(exit);
    expect(request.mock.calls.map(([url]) => url)).toEqual(
      profile ? ["https://api.notte.cc/profiles?page_size=1"] : [],
    );
    const output = log.mock.calls.map((args) => args.join(" ")).join("\n");
    expect(output).not.toContain(hidden);
    expect(output).not.toContain(home);
    return output;
  } finally {
    process.exitCode = priorExit;
    log.mockRestore();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}

it("shows a paused Notte fallback and partial managed mail setup without contacting services", async () => {
  const output = await doctor({
    NOTTE_API_KEY: hidden,
    NOTTE_PAUSED: "1",
    PRIMITIVE_FROM: managed.PRIMITIVE_FROM,
    PRIMITIVE_WEBHOOK_SECRET: hidden,
  });
  expect(output).toMatch(/ok\s+Chrome/);
  expect(output).toMatch(/paused\s+Notte Chrome fallback/);
  expect(output).toMatch(/off\s+smolvm/);
  expect(output).toMatch(
    /missing\s+Primitive PRIMITIVE_API_KEY \(local test inbox\)/,
  );
  expect(output).not.toMatch(/PRIMITIVE_FROM|PRIMITIVE_WEBHOOK_SECRET/);
  expect(output).toMatch(/idle\s+Browser runs 0/);
});

it("does not silently fall back or probe the service when Notte is explicitly selected and paused", async () => {
  const output = await doctor(
    {
      BROWSER_MODE: "notte",
      NOTTE_PAUSED: "1",
      NOTTE_API_KEY: hidden,
      OPENAI_API_KEY: hidden,
    },
    { exit: 1 },
  );
  expect(output).toMatch(/paused\s+Notte BROWSER_MODE requires Notte/);
  expect(output).not.toContain("Chrome");
});

it("checks the default Notte guest and leaves missing smolvm informational", async () => {
  const output = await doctor(
    {
      NOTTE_API_KEY: hidden,
      OPENAI_API_KEY: hidden,
      TRACEROOT_API_KEY: hidden,
      ...managed,
    },
    { profile: true },
  );
  expect(output).toMatch(/ok\s+Notte profile check/);
  expect(output).toMatch(/missing\s+smolvm/);
  expect(output).toMatch(/set\s+Primitive managed test inbox configured/);
  expect(output).toMatch(/set\s+traceroot key configured/);
  expect(output).not.toMatch(/delivered|exported/i);
});

it("names only the missing Notte settings and respects an explicit host worker", async () => {
  const output = await doctor(
    {
      BROWSER_MODE: "notte",
      USE_SMOL: "0",
      OPENAI_API_KEY: hidden,
      APP_URL: "http://localhost:3000",
    },
    { exit: 1 },
  );
  expect(output).toMatch(/missing\s+Notte NOTTE_API_KEY, APP_URL \(HTTPS\)/);
  expect(output).toMatch(/off\s+smolvm/);
  expect(output).not.toContain("OPENAI_API_KEY");
});

it("reports Photon configuration without exposing the project, conversation or sender", async () => {
  const credentials = {
    PHOTON_API_KEY: hidden,
    PHOTON_WEBHOOK_SECRET: hidden,
    PHOTON_PROJECT_ID: hidden,
  };
  expect(await doctor(credentials)).toMatch(
    /missing\s+Photon PHOTON_PAIR_CODE/,
  );
  expect(
    await doctor(credentials, {
      db: { photonSpace: { spaceId: hidden, senderId: hidden } },
    }),
  ).toMatch(/paired\s+Photon conversation configured/);
});

it("finds a guest executable in the isolated home or PATH and respects SMOLVM", async () => {
  const bin = path.join(home, ".local", "bin");
  fs.mkdirSync(bin, { recursive: true });
  const local = path.join(bin, "smolvm");
  fs.writeFileSync(local, "", { mode: 0o700 });
  expect(await doctor({ USE_SMOL: "1" })).toMatch(/ok\s+smolvm/);
  fs.renameSync(local, path.join(home, "bin", "smolvm"));
  expect(await doctor({ USE_SMOL: "1" })).toMatch(/ok\s+smolvm/);
  fs.writeFileSync(local, "", { mode: 0o600 });
  expect(await doctor({ USE_SMOL: "1", SMOLVM: local })).toMatch(
    /missing\s+smolvm/,
  );
});

it("distinguishes local delivery and invalid managed configuration", async () => {
  expect(await doctor()).toMatch(/local\s+Primitive local test inbox/);
  expect(await doctor({ ...managed, PRIMITIVE_MOCK: "1" })).toMatch(
    /local\s+Primitive/,
  );
  const invalid = await doctor({
    ...managed,
    PRIMITIVE_FROM: hidden + "@external.example",
  });
  expect(invalid).toMatch(/missing\s+Primitive PRIMITIVE_FROM/);
});

it("counts open runs, separates stale approvals and omits identifiers", async () => {
  const later = new Date(Date.now() + 60000).toISOString();
  const output = await doctor(
    {},
    {
      db: {
        runs: [
          { id: hidden, status: "waiting_approval", viewerUrl: hidden },
          { id: "other", status: "running" },
          { id: "closed", status: "succeeded", endedAt: "2020-01-01" },
        ],
        approvals: [
          { runId: hidden, status: "pending", expiresAt: later },
          { runId: hidden, status: "pending", expiresAt: "2020-01-01" },
          { runId: "closed", status: "pending", expiresAt: later },
          { runId: "other", status: "denied", expiresAt: later },
        ],
      },
    },
  );
  expect(output).toMatch(/active\s+Browser runs 2/);
  expect(output).toMatch(/pending\s+Approvals 1 pending, 2 stale/);
});

it("keeps the original failure conditions for the browser, planner, and family record", async () => {
  expect(
    await doctor({ CHROME_PATH: path.join(home, "missing") }, { exit: 1 }),
  ).toMatch(/missing\s+Chrome/);
  expect(
    await doctor({ CHROME_MODEL: "1", LLM_PROVIDER: "anthropic" }, { exit: 1 }),
  ).toMatch(/missing\s+Browser planner ANTHROPIC_API_KEY/);
  expect(await doctor({}, { exit: 1, db: { families: {} } })).toMatch(
    /missing\s+Family record/,
  );
});
