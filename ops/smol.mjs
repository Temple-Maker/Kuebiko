// Host-only deployment client. Never pack the cloud token into a guest image.
// https://smolmachines.com/docs/cloud/lifecycle-storage-networking
const base = "https://api.smolmachines.com/v1/machines";
const machineId = /^[a-zA-Z0-9_-]{1,128}$/;
const namePattern = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const integer = (x) => Number.isSafeInteger(x) && x >= 0;
const failure = (message, status = 0) => Object.assign(new Error(message), { status });

function check(ok, message = "Unexpected smol machine response") {
  if (!ok) throw failure(message);
}

function path(id) {
  check(typeof id === "string" && machineId.test(id), "Invalid smol machine ID");
  return "/" + id;
}

// No retries, auth-bearing redirects, provider error bodies or error causes.
async function request(method, suffix, { data, seconds = 60, empty = false } = {}) {
  const token = process.env.SMOL_CLOUD_TOKEN;
  check(token && !/\s/.test(token), "Missing or invalid SMOL_CLOUD_TOKEN");
  const headers = { Authorization: "Bearer " + token, Accept: "application/json" };
  const binary = Buffer.isBuffer(data);
  if (data !== undefined) headers["Content-Type"] = binary ? "application/octet-stream" : "application/json";
  const signal = AbortSignal.timeout(seconds * 1000);
  let response;
  try {
    response = await fetch(base + suffix, {
      method, headers, signal, redirect: "error",
      body: binary ? data : JSON.stringify(data),
    });
    if (response.ok && !empty) return await response.json();
    await response.body?.cancel();
  } catch {
    const problem = signal.aborted ? "timeout" : response ? "invalid response" : "connection failed";
    throw failure("smol " + method + " " + problem, response?.status);
  }
  if (!response.ok) throw failure("smol " + method + " HTTP " + response.status, response.status);
}

function machine(raw, expectedId) {
  check(typeof raw?.id === "string" && machineId.test(raw.id));
  check(!expectedId || raw.id === expectedId, "smol machine ID mismatch");
  check(raw.name == null || typeof raw.name === "string");
  check(typeof raw.state === "string" && /^[a-z_]+$/.test(raw.state));
  check(raw.ready == null || typeof raw.ready === "boolean");
  const visible = raw.public ?? raw.publicIngress ?? null;
  check(visible === null || typeof visible === "boolean");
  check(raw.autoStopSeconds == null || integer(raw.autoStopSeconds));
  check(raw.ttlSeconds == null || integer(raw.ttlSeconds));
  check(raw.ephemeral == null || typeof raw.ephemeral === "boolean");
  const ports = raw.ports ?? [];
  check(Array.isArray(ports) && ports.every(p => integer(p?.port) && p.port > 0 && p.port <= 65535));
  const r = raw.resources;
  check(integer(r?.cpus) && integer(r.memoryMb) && (r.diskGb == null || integer(r.diskGb)));
  check(r.diskDurability == null || ["full", "deferred"].includes(r.diskDurability));
  if (raw.url != null) {
    const u = typeof raw.url === "string" && URL.parse(raw.url);
    check(u && u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash);
  }
  const recovery = raw.recovery;
  check(recovery == null || (typeof recovery.at === "string" && integer(recovery.sizeBytes)));
  // Only return the deployment fields. Omit env, command, file contents,
  // raw provider diagnostics and registry recovery references.
  return {
    id: raw.id, name: raw.name ?? null, state: raw.state,
    ready: raw.ready ?? false, url: raw.url ?? null, public: visible,
    ports: ports.map(({ port }) => ({ port })),
    autoStopSeconds: raw.autoStopSeconds ?? null,
    ephemeral: raw.ephemeral ?? null, ttlSeconds: raw.ttlSeconds ?? null,
    resources: {
      cpus: r.cpus, memoryMb: r.memoryMb, diskGb: r.diskGb ?? null,
      diskDurability: r.diskDurability ?? "full",
    },
    recovery: recovery ? { at: recovery.at, sizeBytes: recovery.sizeBytes } : null,
    recoveryError: raw.recoveryError ? "Recovery export failed" : null,
  };
}

export async function list() {
  const rows = await request("GET", "");
  check(Array.isArray(rows));
  return rows.map(row => machine(row));
}

export async function create(name) {
  check(typeof name === "string" && namePattern.test(name), "Invalid smol machine name");
  // Cloud names are unique. Reconcile by name via list() on *any* uncertain
  // result. Never retry with a fresh name or adopt a pre-existing machine.
  const data = {
    name, source: { type: "image", reference: "node:24-bookworm" },
    resources: { cpus: 2, memoryMb: 4096, diskGb: 12, diskDurability: "full" },
    command: ["/bin/sh", "-c", "until [ -x /opt/florence/start ]; do sleep 2; done; exec /opt/florence/start"],
    network: { mode: "open" }, ports: [{ port: 8080 }], public: false,
    autoStopSeconds: 0, ephemeral: false, start: false,
  };
  try {
    const result = machine(await request("POST", "", { data }));
    check(result.name === name && result.public !== true && result.ephemeral !== true);
    check(result.autoStopSeconds === 0 && result.ttlSeconds === null);
    check(result.resources.diskDurability === "full");
    return result;
  } catch (error) {
    throw failure(error.message + ". Check list() by name before proceeding.", error.status);
  }
}

export async function get(id) {
  return machine(await request("GET", path(id)), id);
}

export async function start(id) {
  // The first start has no listener until /opt/florence/start is installed.
  return machine(await request("POST", path(id) + "/start", { seconds: 300 }), id);
}

export async function stop(id) {
  return machine(await request("POST", path(id) + "/stop", { seconds: 300 }), id);
}

export async function publish(id) {
  const m = await get(id);
  check(m.state === "started" && m.ready && m.ports.length === 1 && m.ports[0].port === 8080,
    "Only a ready, single-port Florence gateway can be published");
  if (m.public !== true) await request("POST", path(id) + "/public", { empty: true });
  return get(id);
}

export async function keepalive(id) {
  const result = await request("POST", path(id) + "/keepalive");
  const deadline = result?.idleDeadline;
  check(deadline === null || (typeof deadline === "string" && Number.isFinite(Date.parse(deadline))));
  return { idleDeadline: deadline };
}

// Run the actual end-to-end health probe as a tracked job, independent
// of shell sessions. A running smol job also keeps this machine active.
export async function watch(id, { startIfMissing = true } = {}) {
  const suffix = path(id) + "/jobs";
  const command = ["/usr/local/bin/node", "/opt/florence/phone-watch.mjs"];
  const { jobs } = await request("GET", suffix);
  check(Array.isArray(jobs));
  const active = jobs.filter(job => job.machineId === id && job.state === "running" &&
    JSON.stringify(job.command) === JSON.stringify(command));
  check(active.length <= 1, "Duplicate monitor jobs");
  if (!active.length && !startIfMissing) return null;
  const job = active[0] ?? await request("POST", suffix, {
    data: { command, user: "10003:10003", cwd: "/var/lib/florence/watch" },
  });
  check(job?.machineId === id && job.state === "running" &&
    typeof job.id === "string" && machineId.test(job.id) &&
    JSON.stringify(job.command) === JSON.stringify(command) &&
    (job.user == null || job.user === "10003:10003") &&
    (job.cwd == null || job.cwd === "/var/lib/florence/watch"),
    "Check monitor state before reattempting launch");
  return { id: job.id, created: !active.length };
}

export async function put(id, absolutePath, bytes, mode = "0600") {
  check(Buffer.isBuffer(bytes), "Expected a Buffer for upload");
  check(typeof mode === "string" && /^0?[0-7]{3}$/.test(mode), "Invalid octal file permissions");
  check(typeof absolutePath === "string" && absolutePath.startsWith("/") &&
    !/[\x00-\x1f\x7f\\]/.test(absolutePath) && absolutePath.isWellFormed(), "Invalid upload path");
  const parts = absolutePath.slice(1).split("/");
  check(parts.every(p => p && p !== "." && p !== ".."), "Invalid upload path");
  const target = path(id) + "/files/" + parts.map(encodeURIComponent).join("/") + "?mode=" + mode;
  await request("PUT", target, { data: bytes, empty: true, seconds: 300 });
}

export async function exec(id, cmdString, timeoutSeconds = 60) {
  check(typeof cmdString === "string" && cmdString.trim() && !cmdString.includes("\0"), "Invalid command");
  check(integer(timeoutSeconds) && timeoutSeconds > 0 && timeoutSeconds <= 86400, "Invalid execution timeout");
  const data = { command: ["/bin/sh", "-c", cmdString], timeoutSeconds };
  const result = await request("POST", path(id) + "/exec", { data, seconds: timeoutSeconds + 30 });
  check(result?.machineId === id && Number.isInteger(result.exitCode));
  check(typeof result.stdout === "string" && typeof result.stderr === "string");
  // The caller owns output redaction. Do not log or include it in errors.
  return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
}
