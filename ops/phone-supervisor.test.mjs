import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { checkLock, exposeSocket, ledgerGuard, manage, publishReadiness, services, supervise, validatePin } from "./phone-supervisor.mjs";

const route = {
  PHOTON_API_KEY: "fixture-api", PHOTON_PROJECT_ID: "fixture-project",
  PHOTON_WEBHOOK_SECRET: "fixture-signing", FLORENCE_TEST_LINE: "+12025550101",
  FLORENCE_TEST_HANDLE: "+12025550102", FLORENCE_TEST_SINCE: "1760000000000",
};
const cfg = {
  ...route, APP_TOKEN: "fixture-app", PRIMITIVE_API_KEY: "fixture-email",
  GOOGLE_PHONE_CONFIG: "fixture-google", KUEBIKO_PHONE_GOOGLE: "1",
  PHOTON_SPACE_ID: "fixture-owner", PHOTON_SENDER_ID: "fixture-sender",
  FLORENCE_SINCE_MS: "1770000000000", KUEBIKO_REMINDERS: "1",
  NODE_OPTIONS: "untrusted", PATH: "untrusted", LD_PRELOAD: "untrusted",
  FLORENCE_TEST_SOCKET: "/wrong", DATA_DIR: "/wrong",
};
const [tester, owner, gateway] = services(cfg, cfg);

test("separate identities, directories, sockets and explicit environment", () => {
  assert.deepEqual([tester.uid, owner.uid, gateway.uid], [10001, 10002, 10002]);
  assert.equal(tester.cwd, "/var/lib/florence/tester/app");
  assert.equal(owner.cwd, "/opt/florence/app");
  assert.equal(tester.env.FLORENCE_TEST_SOCKET, "/var/lib/florence/tester/phone.sock");
  assert.equal(owner.env.FLORENCE_TEST_SOCKET, "/var/lib/florence/owner/tester.sock");
  assert.equal(owner.env.FLORENCE_TEST_SOCKET, gateway.env.FLORENCE_TEST_SOCKET);
  assert.equal(tester.env.FLORENCE_TEST_WORKER, "1");
  assert.equal(owner.env.GOOGLE_PHONE_CONFIG, cfg.GOOGLE_PHONE_CONFIG);
  assert.equal(owner.env.APP_TOKEN, cfg.APP_TOKEN);
  for (const key of ["APP_TOKEN", "KUEBIKO_PHONE_GOOGLE", "GOOGLE_PHONE_CONFIG", "PRIMITIVE_API_KEY",
    "PHOTON_SENDER_ID", "PHOTON_SPACE_ID"])
    assert.equal(tester.env[key], undefined);
  for (const svc of [tester, owner, gateway]) {
    assert.equal(svc.env.NODE_OPTIONS, undefined);
    assert.equal(svc.env.LD_PRELOAD, undefined);
    assert.notEqual(svc.env.PATH, "untrusted");
  }
  assert.equal(tester.env.DATA_DIR, "/var/lib/florence/tester/data");
  assert.equal(owner.env.DATA_DIR, "/var/lib/florence/owner/data");
  assert.equal(gateway.env.GATEWAY_HOST, "0.0.0.0");
  assert.equal(gateway.env.GATEWAY_PORT, "8080");
  assert.equal(gateway.env.FLORENCE_SINCE_MS, cfg.FLORENCE_SINCE_MS);
  assert.equal(gateway.probe.path, "/_gateway-live");
  assert.equal(gateway.expected, 404);
  assert.equal(gateway.env.FLORENCE_LEDGER_READY, "/var/lib/florence/ledger-ready");
  assert.equal(owner.env.FLORENCE_LEDGER_READY, undefined);
  assert.equal(tester.env.FLORENCE_LEDGER_READY, undefined);
  assert.ok(!JSON.stringify(gateway.env).includes("fixture"));
});

test("paired profile guard rejects a missing pin, mixed identity, or changed Google binding", () => {
  const db = { messages: [], photonSpace: { spaceId: "room", personId: "human", senderId: "agent" } };
  const expected = createHash("sha256")
    .update(JSON.stringify([route.PHOTON_PROJECT_ID, "room", "human", "agent", false])).digest("hex");
  const env = { ...route, GOOGLE_PHONE_PAIR: expected };
  assert.equal(validatePin(db, env).digest, expected);
  for (const bad of [null, {}, { messages: [] }, { ...db, messages: null },
    { ...db, photonSpace: { ...db.photonSpace, personId: "another" } }])
    assert.throws(() => validatePin(bad, env));
  for (const change of [{ PHOTON_SPACE_ID: "other" }, { PHOTON_SENDER_ID: "other" },
    { PHOTON_PROJECT_ID: "other" }, { GOOGLE_PHONE_PAIR: "other" }])
    assert.throws(() => validatePin(db, { ...env, ...change }));
});

test("profile faults and collisions cannot silently rebind an existing profile", () => {
  const db = (room, human) => ({ messages: [], photonSpace: {
    personId: human, senderId: "shared-agent", spaceId: room,
  } });
  const original = db("test-room", "tester");
  const saved = db("owner-room", "owner");
  const data = { owner: saved, tester: original };
  const verify = (svc, hash) => validatePin(data[svc.name], route, hash);
  const guard = ledgerGuard([tester, owner, gateway], verify);
  assert.ok(guard().owner && guard().tester);
  data.owner = undefined;
  assert.ok(!guard().owner && guard().tester);
  data.owner = saved;
  data.tester = db("new", "another");
  assert.ok(guard().owner && !guard().tester);
  for (const wrong of [db("owner-room", "tester"), db("test-room", "owner")]) {
    data.tester = wrong;
    const fresh = ledgerGuard([tester, owner], verify);
    assert.ok(!fresh().tester && fresh().owner);
  }
  data.tester = original;
  assert.ok(guard().tester);
});

test("remove only an abandoned empty lock before launch, never from a running process", () => {
  const lock = { uid: 10001, dev: 1, ino: 2, isDirectory: () => true, mtimeMs: 100 };
  const removed = [];
  const file = "/fixture/db.json.lock";
  const attempt = (starting, idle, now, first = lock, next = first) => {
    let count = 0;
    return checkLock(file, 10001, starting, () => idle, now, {
      lstatSync() { return count++ ? next : first; },
      rmdirSync(path) { removed.push(path); },
    });
  };
  assert.equal(attempt(true, true, 100_000, null), true);
  assert.equal(attempt(true, true, 200), false);
  assert.equal(attempt(false, false, 200), true);
  assert.equal(attempt(true, false, 100_000), false);
  assert.equal(attempt(false, true, 100_000), false);
  for (const unsafe of [{ uid: 0 }, { isDirectory: () => false }])
    assert.throws(() => attempt(true, true, 100_000, { ...lock, ...unsafe }));
  for (const unsafe of [{ ino: 4 }, { dev: 3 }, { mtimeMs: 300 }])
    assert.throws(() => attempt(true, true, 100_000, lock, { ...lock, ...unsafe }));
  assert.deepEqual(removed, []);
  assert.ok(attempt(true, true, 100_000));
  assert.deepEqual(removed, [file]);
});

test("publish only an empty, readable freshness marker and remove on failure", t => {
  const base = fs.mkdtempSync(tmpdir() + "/phone-state-");
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const file = base + "/ledger-ready";
  publishReadiness(false, file);
  publishReadiness(true, file);
  const first = fs.statSync(file);
  assert.equal(first.mode & 0o777, 0o644);
  assert.equal(first.size, 0);
  publishReadiness(true, file);
  assert.notEqual(fs.statSync(file).ino, first.ino);
  publishReadiness(false, file);
  assert.deepEqual(fs.readdirSync(base), []);
});

test("a broken tester cannot delay owner and gateway startup or cause gateway restarts", async () => {
  const closing = new AbortController(), launched = [], drained = [];
  let faults = 0;
  await manage([tester, owner, gateway], closing, {
    checkProfile(name) { if (name === "tester") { faults++; throw Error("bad profile"); } },
    launch(svc) {
      launched.push(svc.name);
      return { ended: new AbortController().signal, async stop() { drained.push(svc.name); } };
    },
    probe: async () => true,
    log() {},
    async pause(ms, signal) {
      if (ms === 20_000) return new Promise(resolve => {
        if (signal.aborted) return resolve();
        signal.addEventListener("abort", resolve, { once: true });
      });
      if (faults === 3) closing.abort();
      await new Promise(resolve => setImmediate(resolve));
    },
  });
  assert.deepEqual(launched, ["owner", "gateway"]);
  assert.deepEqual(drained, ["gateway", "owner"]);
});

test("tester safety settings are fixed even when the supplied maps share owner defaults", () => {
  const ownerSettings = {
    ...cfg, PHOTON_MOCK: "0", KUEBIKO_READ_RECEIPTS: "1", PRIMITIVE_MOCK: "0",
    TRACEROOT_ENABLED: "true", MAX_DAILY_USD: "200", MAX_PER_PAYMENT_USD: "100",
    TRACEROOT_API_KEY: "fixture-trace", PHOTON_PAIR_CODE: "fixture-pair", KUEBIKO_GOOGLE: "1",
  };
  const [worker, main] = services(ownerSettings, ownerSettings);
  const expected = {
    PHOTON_MOCK: "0", KUEBIKO_READ_RECEIPTS: "0", PRIMITIVE_MOCK: "1",
    TRACEROOT_ENABLED: "false", MAX_DAILY_USD: "0", MAX_PER_PAYMENT_USD: "0",
  };
  for (const [key, value] of Object.entries(expected)) {
    assert.equal(worker.env[key], value);
    assert.equal(main.env[key], ownerSettings[key]);
  }
  for (const key of ["TRACEROOT_API_KEY", "PHOTON_PAIR_CODE", "KUEBIKO_GOOGLE"])
    assert.equal(worker.env[key], undefined);
});

test("reject mismatched routing, mocks, missing authentication and invalid epochs", () => {
  for (const prop of Object.keys(route))
    assert.throws(() => services(cfg, { ...route, [prop]: "different" }));
  for (const p of [{ APP_TOKEN: "" }, { FLORENCE_SINCE_MS: "42" }, { PHOTON_MOCK: "1" },
    { FLORENCE_TEST_HANDLE: cfg.FLORENCE_TEST_LINE }, { FLORENCE_TEST_LINE: "" }])
    assert.throws(() => services({ ...cfg, ...p }, { ...route, ...p }));
});

function socketFs(patch = {}, after = {}) {
  const socket = { isSocket: () => true, uid: 10001, mode: 0o600, dev: 3, ino: 12, ...patch };
  const ops = [];
  const io = {
    lstatSync: file => file === tester.env.FLORENCE_TEST_SOCKET ? socket : { ...socket, ...after },
    mkdtempSync: () => "/root-only",
  };
  for (const key of ["linkSync", "lchownSync", "chmodSync", "renameSync", "rmSync"])
    io[key] = (...args) => ops.push([key, ...args]);
  return { ops, io };
}

test("expose only the verified socket, with no writable paths during chown", () => {
  const { ops, io } = socketFs();
  exposeSocket(io);
  assert.deepEqual(ops, [
    ["linkSync", tester.env.FLORENCE_TEST_SOCKET, "/root-only/inbound"],
    ["lchownSync", "/root-only/inbound", 10002, 10002],
    ["chmodSync", "/root-only/inbound", 0o600],
    ["renameSync", "/root-only/inbound", owner.env.FLORENCE_TEST_SOCKET],
    ["rmSync", "/root-only", { recursive: true, force: true }],
  ]);
});

test("reject non-sockets, owner mismatches, insecure modes and staging races", () => {
  for (const { io, ops } of [
    socketFs({ isSocket: () => false }), socketFs({ uid: 0 }), socketFs({ mode: 0o660 }),
    socketFs({}, { isSocket: () => false }), socketFs({}, { ino: 99 }), socketFs({}, { dev: 77 }),
  ]) {
    assert.throws(() => exposeSocket(io));
    assert.ok(!ops.some(([op]) => ["lchownSync", "renameSync"].includes(op)));
  }
});

test("recover failed start, crash and unresponsive child without concurrent generations", async () => {
  const shutdown = new AbortController();
  let launches = 0, active = 0, ready = 0, exposed = 0, probe = 0, end, maxActive = 0;
  const logs = [];
  const stale = [];
  await supervise(tester, shutdown.signal, () => ready++, {
    clearStale: file => stale.push(file),
    log: (_service, msg) => logs.push(msg),
    launch() {
      if (++launches === 1) throw Error("private startup error");
      end = new AbortController();
      maxActive = Math.max(maxActive, ++active);
      probe = 0;
      return { ended: end.signal, stop: () => active-- };
    },
    probe() { return ++probe === 1; },
    exposeSocket() { exposed++; },
    pause(ms) {
      if (launches === 2 && ms === 20_000) end.abort();
      if (launches >= 4) shutdown.abort();
    },
  });
  assert.equal(launches, 4);
  assert.equal(maxActive, 1);
  assert.equal(active, 0);
  assert.equal(ready, 3);
  assert.equal(exposed, 3);
  assert.deepEqual(stale, Array(4).fill([tester.env.FLORENCE_TEST_SOCKET, owner.env.FLORENCE_TEST_SOCKET]).flat());
  assert.deepEqual(logs, ["restarting", "ready", "restarting", "ready", "restarting", "ready"]);
});
