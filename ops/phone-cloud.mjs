// Small host-side control for one existing machine. Never provisions a VM,
// changes a provider destination or sends a test message.
import { readFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { healthUrl } from "./phone-watch.mjs";
import * as smol from "./smol.mjs";

export async function service(target, mode, api = smol, request = fetch, wait = sleep) {
  if (mode !== "status" && mode !== "recover") throw Error("Use status or recover");
  const { id, name, origin } = target;
  const url = healthUrl(origin);
  function validate(m) {
    if (!id || !name || m.id !== id || m.name !== name || m.ephemeral !== false ||
        m.ttlSeconds !== null || m.autoStopSeconds !== 0 || m.ports.length !== 1 ||
        m.ports[0].port !== 8080 || (m.url && new URL(m.url).origin !== origin))
      throw Error("Machine identity or configuration mismatch");
    return m;
  }
  let m = validate(await api.get(id));
  if (mode === "recover") {
    if (m.state === "stopped") m = validate(await api.start(id));
    for (let i = 0; i < 60 && !m.ready && ["starting", "started"].includes(m.state); i++) {
      await wait(2000);
      m = validate(await api.get(id));
    }
  }
  const report = { state: m.state, recoveryAt: m.recovery?.at ?? null,
    recoveryError: !!m.recoveryError, online: false };
  // A stopped machine may wake on public traffic. Status leaves it alone.
  if (!m.ready || m.state !== "started" || !m.url) return report;
  const probes = [
    [url.pathname, "GET", 200],
    ["/api/state", "GET", 404],
    ["/api/google", "GET", 404],
    ["/api/photon/webhook", "POST", 401],
    ["/api/primitive/webhook", "POST", 401],
  ];
  for (const [path, method, expected] of probes) {
    const probe = () => request(new URL(path, origin), {
      method, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12000),
    });
    let res = await probe();
    // The port may be available before both listeners have loaded their
    // ledgers. Only wait for a warming gateway, never repeat a webhook.
    if (mode === "recover" && path === "/healthz") {
      for (let i = 0; i < 30 && [502, 503, 504].includes(res.status); i++) {
        await res.body?.cancel();
        await wait(2000);
        res = await probe();
      }
    }
    if (res.status !== expected || (path === "/healthz" && await res.text() !== "ok")) {
      return { ...report, failed: path, status: res.status };
    }
  }
  if (mode === "recover") {
    report.monitor = (await api.watch(id)).created ? "started" : "already running";
  } else {
    report.monitor = await api.watch(id, { startIfMissing: false }) ? "running" : "missing";
  }
  return { ...report, online: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const file = process.env.FLORENCE_CLOUD_TARGET;
    const result = await service(JSON.parse(readFileSync(file, "utf8")), process.argv[2]);
    console.log(result);
    if (!result.online || result.monitor === "missing") process.exitCode = 1;
  } catch (error) {
    console.error("Unable to verify the configured machine.", error.status || "");
    process.exitCode = 1;
  }
}
