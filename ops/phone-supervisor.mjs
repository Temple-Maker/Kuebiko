// Linux, Node 24. A single supervisor owns the three processes on this VM.
// No dotenv, shell invocation, inherited child environment or raw app logs.
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const root = "/var/lib/florence";
const app = "/opt/florence/app";
const owner = root + "/owner";
const tester = root + "/tester";
const ownSocket = owner + "/tester.sock";
const testSocket = tester + "/phone.sock";
const ownId = 10002;
const testId = 10001;
const ledgerReady = root + "/ledger-ready";
const shared = [
  "PHOTON_API_KEY", "PHOTON_PROJECT_ID", "PHOTON_WEBHOOK_SECRET",
  "FLORENCE_TEST_HANDLE", "FLORENCE_TEST_LINE", "FLORENCE_TEST_SINCE",
];
const testKeys = [
  ...shared, "OPENAI_API_KEY", "LLM_MODEL", "LLM_PROVIDER", "KUEBIKO_PLANNER_MODEL",
  "KUEBIKO_AUTONOMY", "KUEBIKO_MEDIA", "KUEBIKO_REMINDERS", "KUEBIKO_WEB_SEARCH",
  "KUEBIKO_WEB_SEARCH_DAILY_LIMIT", "KUEBIKO_RICH_MESSAGES", "KUEBIKO_ARTIFACTS",
];
const select = (env, keys) => Object.fromEntries(keys.filter(k => k in env).map(k => [k, env[k]]));
const check = (ok) => { if (!ok) throw Error("Invalid service configuration"); };

function load(name) {
  const file = "/etc/florence/" + name + ".json";
  const st = fs.lstatSync(file);
  check(st.isFile() && st.uid === 0 && !(st.mode & 0o077));
  const obj = JSON.parse(fs.readFileSync(file, "utf8"));
  check(obj && typeof obj === "object" && !Array.isArray(obj));
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => {
    check(/^[A-Z][A-Z0-9_]*$/.test(k) && (typeof v === "string" || Number.isSafeInteger(v)));
    check(!String(v).includes("\0"));
    return [k, String(v)];
  }));
}

function base(dir, socket) {
  return {
    NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1", TZ: "America/Los_Angeles",
    PATH: dirname(process.execPath) + ":/usr/local/bin:/usr/bin:/bin",
    HOME: dir + "/home", TMPDIR: dir + "/tmp", DATA_DIR: dir + "/data",
    FLORENCE_TEST_SOCKET: socket,
  };
}

export function services(o, t) {
  check(o.APP_TOKEN?.trim() && shared.every(k => o[k]?.trim() && t[k] === o[k]));
  for (const stamp of [o.FLORENCE_SINCE_MS, o.FLORENCE_TEST_SINCE])
    check(Number.isSafeInteger(Number(stamp)) && Number(stamp) >= 1_000_000_000_000);
  const number = /^\+1[2-9]\d{9}$/;
  check(number.test(o.FLORENCE_TEST_HANDLE) && number.test(o.FLORENCE_TEST_LINE) &&
    o.FLORENCE_TEST_HANDLE !== o.FLORENCE_TEST_LINE);
  check(!["1", "true"].includes(o.PHOTON_MOCK) && !["1", "true"].includes(t.PHOTON_MOCK));
  const ownerKeys = Object.keys(o).filter(k =>
    /^(?:APP_|PHOTON_|PRIMITIVE_|GOOGLE_PHONE_|OPENAI_|ANTHROPIC_|KUEBIKO_|CAL_|NOTTE_|TRACEROOT_|LLM_|BROWSER_|CHROME_|FLORENCE_TEST_)/.test(k)
  );
  return [
    {
      name: "tester", uid: testId, cwd: tester + "/app",
      pinned: t.FLORENCE_PROFILE_DIGEST,
      args: ["--import", "tsx", "scripts/tester.ts"],
      env: {
        ...select(t, testKeys), ...base(tester, testSocket), FLORENCE_TEST_WORKER: "1",
        PHOTON_MOCK: "0", KUEBIKO_READ_RECEIPTS: "0", PRIMITIVE_MOCK: "1",
        TRACEROOT_ENABLED: "false", MAX_DAILY_USD: "0", MAX_PER_PAYMENT_USD: "0",
      },
      probe: { socketPath: testSocket, method: "POST", path: "/inbound" }, expected: 401,
    },
    {
      name: "owner", uid: ownId, cwd: app,
      pinned: o.FLORENCE_PROFILE_DIGEST,
      args: ["node_modules/next/dist/bin/next", "start", "-H", "127.0.0.1", "-p", "3212"],
      env: {
        ...select(o, [...ownerKeys, "USE_SMOL", "SMOLVM", "MAX_DAILY_USD", "MAX_PER_PAYMENT_USD",
          "ALLOWED_PAYEES", "APPROVAL_TIMEOUT_SEC", "NOTIFY_EMAIL", "FAMILY_OFFLINE", "SSL_CERT_FILE"]),
        ...base(owner, ownSocket), PORT: "3212", FLORENCE_TEST_WORKER: "0",
      },
      probe: { host: "127.0.0.1", port: 3212, path: "/api/state" }, expected: 401,
    },
    {
      name: "gateway", uid: ownId, cwd: "/opt/florence",
      args: ["/opt/florence/phone-gateway.mjs"],
      env: {
        ...base(owner, ownSocket), GATEWAY_HOST: "0.0.0.0", GATEWAY_PORT: "8080",
        FLORENCE_SINCE_MS: o.FLORENCE_SINCE_MS, FLORENCE_LEDGER_READY: ledgerReady,
      },
      // An unserved route is independent of either backend. /healthz reports
      // combined readiness externally and must never restart a healthy gateway.
      probe: { host: "127.0.0.1", port: 8080, path: "/_gateway-live" }, expected: 404,
    },
  ];
}

export function standby() {
  return {
    name: "monitor", uid: 10003, cwd: root + "/watch",
    args: ["/opt/florence/phone-watch.mjs", "--standby"],
    env: { NODE_ENV: "production", HOME: root + "/watch" },
  };
}

// A phone listener can return 401 even if its DB was lost. Do not allow an
// empty ledger to replace a pairing or switch identities across child restarts.
export function validatePin(db, env, expected) {
  const p = db?.photonSpace;
  check(Array.isArray(db?.messages) && [p?.spaceId, p?.personId, p?.senderId].every(
    id => typeof id === "string" && /^[A-Za-z0-9_-]{1,180}$/.test(id)
  ));
  check(p.personId !== p.senderId && (!env.PHOTON_SPACE_ID || p.spaceId === env.PHOTON_SPACE_ID)
    && (!env.PHOTON_SENDER_ID || p.senderId === env.PHOTON_SENDER_ID));
  const digest = createHash("sha256").update(JSON.stringify([
    env.PHOTON_PROJECT_ID, p.spaceId, p.personId, p.senderId, false,
  ])).digest("hex");
  check((!expected || digest === expected) && (!env.GOOGLE_PHONE_PAIR || digest === env.GOOGLE_PHONE_PAIR));
  return { space: p.spaceId, person: p.personId, digest };
}

// The JSON store uses an empty directory as a write lock, with no owner
// metadata. Age alone cannot prove abandonment. Only recover it before a
// launch, with no process running as that profile (except our HTTP gateway).
function quiescent(uid, gatewayPid) {
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === gatewayPid) continue;
    try {
      const ids = fs.readFileSync("/proc/" + entry + "/status", "utf8").match(/^Uid:\s*(.+)$/m);
      if (!ids || ids[1].trim().split(/\s+/).map(Number).includes(uid)) return false;
    } catch (e) {
      if (e.code !== "ENOENT") return false;
    }
  }
  return true;
}

export function checkLock(file, uid, beforeLaunch, idle, now = Date.now(), io = fs) {
  const st = io.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return true;
  check(st.isDirectory() && st.uid === uid);
  if (now - st.mtimeMs < 30_000) return !beforeLaunch;
  if (!beforeLaunch || !idle()) return false;
  const current = io.lstatSync(file);
  check(current.dev === st.dev && current.ino === st.ino && current.mtimeMs === st.mtimeMs);
  io.rmdirSync(file); // Never recursively delete a directory or touch the ledger.
  return true;
}

// Pin every path component in profile-writable storage. The root supervisor
// must never follow a symlink or read a device on behalf of a worker.
function readProfile(service, expected, launching, gatewayPid) {
  const { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fds = [];
  function open(file, directory) {
    const fd = fs.openSync(file, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | (directory ? O_DIRECTORY : 0));
    fds.push(fd);
    const st = fs.fstatSync(fd);
    check(st.uid === service.uid && !(st.mode & 0o077) && (directory ?
      st.isDirectory() && (st.mode & 0o700) === 0o700 :
      st.isFile() && (st.mode & 0o400) && st.nlink === 1));
    return fd;
  }
  try {
    const home = open(dirname(service.env.DATA_DIR), true);
    const data = open("/proc/self/fd/" + home + "/data", true);
    const file = "/proc/self/fd/" + data + "/db.json";
    const pin = validatePin(JSON.parse(fs.readFileSync(open(file, false), "utf8")), service.env, expected);
    return { ...pin, writable: checkLock(file + ".lock", service.uid, launching,
      () => quiescent(service.uid, gatewayPid)) };
  } finally {
    for (const fd of fds.reverse()) fs.closeSync(fd);
  }
}

export function ledgerGuard(tasks, read = readProfile) {
  const expected = new Map();
  return (launching, gatewayPid) => {
    const pins = {};
    for (const service of tasks) {
      const key = service.name;
      if (key === "gateway") continue;
      try {
        pins[key] = read(service, expected.get(key) ?? service.pinned, key === launching, gatewayPid);
      } catch { /* No raw paths, data or parse errors in service logs. */ }
    }
    const { tester: t, owner: o } = pins;
    if (t && o && (t.person === o.person || t.space === o.space)) delete pins.tester;
    for (const [key, pin] of Object.entries(pins)) expected.set(key, pin.digest);
    return pins;
  };
}

export function publishReadiness(ok, file = ledgerReady) {
  if (!ok) return fs.rmSync(file, { force: true });
  const temp = file + "." + process.pid;
  fs.writeFileSync(temp, "", { mode: 0o600 });
  fs.chmodSync(temp, 0o644);
  fs.renameSync(temp, file);
}

// Never unlink a live listener, symlink, or ordinary file. A crash leaves
// the Unix socket behind, whereas a normal Node server.close removes it.
async function clearStale(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) return;
  check(st.isSocket() && [testId, ownId].includes(st.uid));
  const stale = await new Promise(resolve => {
    const s = net.createConnection(file);
    s.once("connect", () => { s.destroy(); resolve(false); });
    s.once("error", err => resolve(err.code === "ECONNREFUSED"));
    s.setTimeout(1500, () => { s.destroy(); resolve(false); });
  });
  const current = fs.lstatSync(file);
  check(stale && st.dev === current.dev && st.ino === current.ino);
  fs.unlinkSync(file);
}

// Pin the socket inode inside a root-only staging directory before changing
// ownership. Only the socket crosses the boundary. Never chown a pathname
// that the tester or owner can replace. All three directories share a disk.
export function exposeSocket(io = fs) {
  const original = io.lstatSync(testSocket);
  check(original.isSocket() && original.uid === testId && (original.mode & 0o777) === 0o600);
  const stage = io.mkdtempSync(root + "/.socket-");
  const file = stage + "/inbound";
  try {
    io.linkSync(testSocket, file);
    const link = io.lstatSync(file);
    check(link.isSocket() && link.ino === original.ino && link.dev === original.dev);
    io.lchownSync(file, ownId, ownId);
    io.chmodSync(file, 0o600);
    io.renameSync(file, ownSocket);
  } finally {
    io.rmSync(stage, { recursive: true, force: true });
  }
}

async function probe(service, signal) {
  if (service.name === "monitor") return true;
  return new Promise(resolve => {
    const req = http.request({
      ...service.probe, agent: false,
      signal: AbortSignal.any([signal, AbortSignal.timeout(3000)]),
    }, res => { res.resume(); resolve(res.statusCode === service.expected); });
    req.on("error", () => resolve(false));
    req.end();
  });
}

function launch(service) {
  const child = spawn(process.execPath, service.args, {
    cwd: service.cwd, uid: service.uid, gid: service.uid,
    env: service.env, stdio: "ignore", detached: true,
  });
  const ended = new AbortController();
  const done = new Promise(resolve => {
    const onEnd = () => { ended.abort(); resolve(); };
    child.once("exit", onEnd);
    child.once("error", onEnd);
  });
  const send = signal => {
    if (!child.pid) return;
    try { process.kill(-child.pid, signal); }
    catch (error) { if (error.code !== "ESRCH") throw error; }
  };
  return {
    pid: child.pid,
    ended: ended.signal,
    async stop() {
      send("SIGTERM");
      if (!ended.signal.aborted)
        await Promise.race([done, sleep(12_000, undefined, { ref: false })]);
      send("SIGKILL");
      await done;
    },
  };
}

const pause = (ms, signal) => sleep(ms, undefined, { signal }).catch(() => {});
const log = (svc, status) => console.info("[florence]", svc.name, status);
const local = { clearStale, exposeSocket, probe, launch, pause, log };

// Restart just the failed child. Preserve all other active conversations.
export async function supervise(service, signal, onReady, io = local) {
  let backoff = 1000;
  while (!signal.aborted) {
    let child;
    try {
      io.checkProfile?.(service.name, true);
      if (service.name === "tester") {
        await io.clearStale(testSocket);
        await io.clearStale(ownSocket);
      }
      if (signal.aborted) break;
      child = io.launch(service);
      if (service.name === "gateway") io.gatewayPid = child.pid;
      const stopped = AbortSignal.any([signal, child.ended]);
      const start = Date.now();
      while (!stopped.aborted && !(await io.probe(service, stopped))) {
        if (Date.now() - start > 60_000) throw Error("Startup timeout");
        await io.pause(300, stopped);
      }
      if (!stopped.aborted) {
        if (service.name === "tester") io.exposeSocket();
        io.log(service, "ready");
        onReady();
        let misses = 0;
        while (!stopped.aborted) {
          await io.pause(20_000, stopped);
          if (stopped.aborted) break;
          io.checkProfile?.(service.name, false);
          if (await io.probe(service, stopped)) {
            misses = 0;
            backoff = 1000;
          } else if (++misses === 3) break;
        }
      }
    } catch {
      // Child errors, command arguments and upstream responses can be private.
    } finally {
      await child?.stop();
      if (service.name === "gateway") io.gatewayPid = undefined;
    }
    if (!signal.aborted) {
      io.log(service, "restarting");
      await io.pause(backoff, signal);
      backoff = Math.min(backoff * 2, 30_000);
    }
  }
}

// Each process gets its own retry loop immediately, even if the tester
// never binds. Drain the public listener first during a graceful shutdown.
export async function manage(tasks, closing, io = local) {
  const closed = new Promise(resolve => closing.signal.addEventListener("abort", resolve, { once: true }));
  const running = [];
  for (const task of tasks) {
    if (closing.signal.aborted) break;
    const cancel = new AbortController();
    const done = supervise(task, cancel.signal, () => {}, io).catch(() => {
      process.exitCode = 1;
      closing.abort();
    });
    running.push({ cancel, done });
  }
  if (!closing.signal.aborted) await closed;
  for (const { cancel, done } of running.reverse()) {
    cancel.abort();
    await done;
  }
}

async function main() {
  check(process.platform === "linux" && process.getuid() === 0);
  process.umask(0o077);
  process.setgroups([]);
  const parent = fs.lstatSync(root);
  check(parent.isDirectory() && parent.uid === 0 && !(parent.mode & 0o022));
  for (const [dir, uid] of [[owner, ownId], [tester, testId]]) {
    const st = fs.lstatSync(dir);
    check(st.isDirectory() && st.uid === uid && st.dev === parent.dev && (st.mode & 0o777) === 0o700);
  }
  for (const file of [".env", ".env.local", ".env.production", ".env.production.local"])
    check(!fs.existsSync(app + "/" + file));
  const tasks = services(load("owner"), load("tester"));
  const guard = ledgerGuard(tasks);
  const io = {
    ...local,
    checkProfile(key, launching) {
      if (key === "gateway" || key === "monitor") return;
      const row = guard(launching ? key : undefined, this.gatewayPid)[key];
      check(row && (!launching || row.writable));
    },
  };
  const closing = new AbortController();
  const shutdown = () => closing.abort();
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, shutdown);
  function stamp() {
    const pins = guard();
    try { publishReadiness(pins.owner?.writable && pins.tester?.writable); }
    catch { log({ name: "ledger" }, "health unavailable"); }
  }
  stamp();
  const timer = setInterval(stamp, 15_000);
  try {
    await manage([standby(), ...tasks], closing, io);
  } finally {
    clearInterval(timer);
    publishReadiness(false);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch(() => {
    console.error("[florence] supervisor startup failed");
    process.exitCode = 1;
  });
