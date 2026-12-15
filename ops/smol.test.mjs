import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { create, get, keepalive, publish, put, watch } from "./smol.mjs";

const token = "fixture-host-only";
const privateText = "fixture-private-response";
const base = "https://api.smolmachines.com/v1/machines";
const machine = {
  id: "vm-fixture", name: "florence-test", state: "stopped", ready: false,
  public: false, autoStopSeconds: 0, ephemeral: false, ttlSeconds: null,
  ports: [{ port: 8080 }],
  resources: { cpus: 2, memoryMb: 4096, diskGb: 12, diskDurability: "full" },
};
const { id } = machine;
const command = ["/usr/local/bin/node", "/opt/florence/phone-watch.mjs"];
const job = { id: "job-fixture", machineId: id, state: "running", command };

// Every request is intercepted, including any unexpected retry or redirect.
function fixture(t, ...replies) {
  const env = process.env;
  process.env = { SMOL_CLOUD_TOKEN: token };
  t.after(() => { process.env = env; });
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const reply = replies[calls.length];
    calls.push({ url, ...options });
    if (reply instanceof Error) throw reply;
    if (reply === undefined) throw Error("Unexpected request");
    return reply instanceof Response ? reply : Response.json(reply);
  });
  t.after(() => {
    assert.equal(calls.length, replies.length);
    for (const call of calls) {
      assert.ok(call.url.startsWith(base));
      assert.equal(call.redirect, "error");
      assert.equal(call.headers.Authorization, "Bearer " + token);
      assert.ok(!call.url.includes(token) && !String(call.body).includes(token));
    }
  });
  return calls;
}

test("create a stopped, private, durable machine with only the gateway port", async t => {
  const calls = fixture(t, machine);
  const result = await create(machine.name);
  assert.equal(result.id, id);
  assert.equal(calls[0].method, "POST");
  assert.equal(calls[0].url, base);
  const body = JSON.parse(calls[0].body);
  assert.equal(body.name, machine.name);
  assert.equal(body.public, false);
  assert.equal(body.start, false);
  assert.equal(body.ephemeral, false);
  assert.equal(body.autoStopSeconds, 0);
  assert.equal(body.ttlSeconds, undefined);
  assert.equal(body.resources.diskDurability, "full");
  assert.deepEqual(body.ports, [{ port: 8080 }]);
  assert.equal(body.env, undefined);
  assert.match(body.command.at(-1), /exec \/opt\/florence\/start/);
});

for (const [reason, reply, status] of [
  ["conflict", new Response(privateText, { status: 409 }), 409],
  ["server error", new Response(privateText, { status: 503 }), 503],
  ["lost connection", Error(token + privateText), 0],
  ["invalid JSON", new Response(privateText, { status: 201 }), 201],
  ["unexpected name", { ...machine, name: privateText }, 0],
  ["public ingress", { ...machine, public: true }, 0],
  ["ephemeral disk", { ...machine, ephemeral: true }, 0],
  ["deferred writes", { ...machine, resources: { ...machine.resources, diskDurability: "deferred" } }, 0],
  ["idle cutoff", { ...machine, autoStopSeconds: 1800 }, 0],
  ["expiration", { ...machine, ttlSeconds: 300 }, 0],
]) {
  test(`uncertain create (${reason}) requires reconciliation without a retry`, async t => {
    const calls = fixture(t, reply);
    await assert.rejects(create(machine.name), error => {
      assert.equal(error.status, status);
      assert.match(error.message, /list\(\) by name/);
      assert.ok(!inspect(error).includes(token) && !inspect(error).includes(privateText));
      return true;
    });
    assert.equal(calls[0].method, "POST");
  });
}

test("readback omits secrets, provider diagnostics and recovery locations", async t => {
  const recovery = { at: "2026-12-15T01:00:00Z", sizeBytes: 1024 };
  fixture(t, {
    ...machine, env: { KEY: privateText }, command: [privateText],
    recovery: { ...recovery, reference: privateText }, recoveryError: privateText,
  });
  const result = await get(id);
  assert.deepEqual(result.recovery, recovery);
  assert.ok(result.recoveryError);
  assert.ok(!JSON.stringify(result).includes(privateText));
});

test("private uploads encode path components and default to owner-only mode", async t => {
  const calls = fixture(t, new Response(null, { status: 204 }));
  const bytes = Buffer.from(privateText);
  await assert.rejects(put(id, "/etc/../secret", bytes));
  await put(id, "/etc/florence/file #1", bytes);
  assert.equal(calls[0].url, base + "/" + id + "/files/etc/florence/file%20%231?mode=0600");
  assert.equal(calls[0].method, "PUT");
  assert.deepEqual(calls[0].body, bytes);
});

test("publishing refuses a mismatched, unready or multi-port machine before any write", async t => {
  const ready = { ...machine, state: "started", ready: true };
  const calls = fixture(t, { ...ready, id: "another" }, machine,
    { ...ready, ports: [...machine.ports, { port: 3212 }] });
  for (let i = 0; i < 3; i++) await assert.rejects(publish(id));
  assert.ok(calls.every(call => call.method === "GET"));
});

test("keepalive preserves the effective deadline, including null, and rejects missing data", async t => {
  const idleDeadline = "2026-12-15T02:30:00Z";
  const calls = fixture(t, { idleDeadline: null }, { idleDeadline }, {}, { idleDeadline: "bad" });
  assert.deepEqual(await keepalive(id), { idleDeadline: null });
  assert.deepEqual(await keepalive(id), { idleDeadline });
  await assert.rejects(keepalive(id));
  await assert.rejects(keepalive(id));
  assert.ok(calls.every(call => call.url === base + "/" + id + "/keepalive" && call.method === "POST"));
});

test("monitor starts once as its own user, ignoring lost and unrelated jobs", async t => {
  const calls = fixture(t, { jobs: [
    { ...job, state: "lost" }, { ...job, state: "exited" },
    { ...job, command: [...command, "--other"] }, { ...job, machineId: "another" },
  ] }, job);
  assert.deepEqual(await watch(id), { id: job.id, created: true });
  assert.deepEqual(calls.map(c => c.method), ["GET", "POST"]);
  assert.ok(calls.every(c => c.url === base + "/" + id + "/jobs"));
  assert.deepEqual(JSON.parse(calls[1].body), { command, user: "10003:10003", cwd: "/var/lib/florence/watch" });
});

test("monitor reuses the existing job and refuses ambiguous lists without launching", async t => {
  const calls = fixture(t, { jobs: [job] }, { jobs: [job, { ...job, id: "other" }] }, {});
  assert.deepEqual(await watch(id), { id: job.id, created: false });
  await assert.rejects(watch(id), /Duplicate monitor jobs/);
  await assert.rejects(watch(id));
  assert.ok(calls.every(c => c.method === "GET"));
});

test("read-only monitoring reports a missing job without starting one", async t => {
  const calls = fixture(t, { jobs: [{ ...job, state: "lost" }] }, { jobs: [job] });
  assert.equal(await watch(id, { startIfMissing: false }), null);
  assert.deepEqual(await watch(id, { startIfMissing: false }), { id: job.id, created: false });
  assert.deepEqual(calls.map(c => c.method), ["GET", "GET"]);
});

test("monitor never retries an ambiguous launch or discloses request diagnostics", async t => {
  const calls = fixture(t, { jobs: [] }, Error(token + privateText));
  await assert.rejects(watch(id), error => !inspect(error).includes(token) && !inspect(error).includes(privateText));
  assert.deepEqual(calls.map(c => c.method), ["GET", "POST"]);
});

test("monitor rejects missing IDs on reuse and on create", async t => {
  const malformed = { ...job, id: undefined };
  const calls = fixture(t, { jobs: [malformed] }, { jobs: [] }, malformed);
  await assert.rejects(watch(id));
  await assert.rejects(watch(id));
  assert.deepEqual(calls.map(c => c.method), ["GET", "GET", "POST"]);
});

test("monitor refuses a running probe with unexpected privileges or working directory", async t => {
  const calls = fixture(t, { jobs: [{ ...job, user: "0:0" }] }, { jobs: [{ ...job, cwd: "/root" }] });
  await assert.rejects(watch(id));
  await assert.rejects(watch(id));
  assert.deepEqual(calls.map(c => c.method), ["GET", "GET"]);
});

test("monitor verifies the job returned by the provider without a second launch", async t => {
  const changes = [{ command: ["/other"] }, { state: "lost" }, { machineId: "other" }];
  const calls = fixture(t, ...changes.flatMap(change => [{ jobs: [] }, { ...job, ...change }]));
  for (let i = 0; i < changes.length; i++) await assert.rejects(watch(id));
  assert.deepEqual(calls.map(c => c.method), changes.flatMap(() => ["GET", "POST"]));
});
