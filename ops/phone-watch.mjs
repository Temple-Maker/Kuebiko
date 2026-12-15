// An unprivileged smol background job. No provider keys or message traffic.
import { readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";

export function healthUrl(origin) {
  const u = new URL(origin);
  if (u.protocol !== "https:" || origin !== u.origin || u.port ||
      !u.hostname.endsWith(".smolmachines.com")) throw Error("Expected a smol HTTPS origin");
  return new URL("/healthz", u);
}

export async function check(url, request = fetch) {
  try {
    const response = await request(url, {
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(12000),
    });
    return response.status === 200 && (await response.text()) === "ok";
  } catch {
    return false;
  }
}

export async function monitor(url, record, request = fetch, wait = pause, primaryActive = () => false) {
  let failures = 0;
  for (;;) {
    if (primaryActive()) {
      await wait(60_000);
      continue;
    }
    const ok = await check(url, request);
    failures = ok ? 0 : failures + 1;
    record({ at: Date.now(), ok, failures });
    // Keep a failing endpoint observable without repeatedly hitting it.
    await wait(ok ? 5 * 60000 : 60000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = healthUrl(readFileSync("/opt/florence/origin", "utf8").trim());
  const standby = process.argv.includes("--standby");
  const primary = "/var/lib/florence/watch/health.json";
  const file = standby ? "/var/lib/florence/watch/standby.json" : primary;
  await monitor(url, result => {
    try {
      const next = file + "." + process.pid;
      writeFileSync(next, JSON.stringify(result), { mode: 0o600 });
      renameSync(next, file);
    } catch {
      // A full disk must not terminate checks or log private request data.
    }
  }, fetch, pause, () => {
    if (!standby) return false;
    try {
      const age = Date.now() - statSync(primary).mtimeMs;
      return age >= 0 && age < 360_000;
    } catch { return false; }
  });
}
