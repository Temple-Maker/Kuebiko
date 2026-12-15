import { test } from "node:test";
import assert from "node:assert/strict";
import { service } from "./phone-cloud.mjs";

const origin = "https://example.smolmachines.com";
const target = { id: "fixture", name: "test", origin };
const stopped = { ...target, url: null, ready: false, state: "stopped",
  ephemeral: false, ttlSeconds: null, autoStopSeconds: 0, ports: [{ port: 8080 }] };
const live = { ...stopped, url: origin, ready: true, state: "started" };
const never = () => assert.fail("Unexpected call");
const api = { get: () => stopped, start: never, watch: never };

test("status never wakes a stopped VM", async () => {
  const result = await service(target, "status", api, never, never);
  assert.equal(result.online, false);
  assert.equal(result.state, "stopped");
});

test("reject a different machine, public port or URL before contacting it", async () => {
  for (const changes of [{ id: "other" }, { name: "other" }, { ports: [{ port: 80 }] },
    { url: "https://other.smolmachines.com" }, { ephemeral: true }, { ttlSeconds: 300 }])
    await assert.rejects(service(target, "recover", { ...api, get: () => ({ ...live, ...changes }) }, never));
});

test("recover starts the pinned machine once and checks both webhook protections before the job", async () => {
  const calls = [];
  let started = false;
  const recovery = {
    get() { return started ? live : stopped; },
    start(id) { calls.push(id); started = true; return { ...live, ready: false }; },
    watch() { calls.push("watch"); return { created: false }; },
  };
  const result = await service(target, "recover", recovery, (url, options) => {
    assert.equal(url.origin, origin);
    assert.equal(options.redirect, "error");
    assert.equal(options.headers, undefined);
    calls.push(url.pathname);
    if (url.pathname === "/healthz") return new Response("ok");
    return new Response(null, { status: options.method === "POST" ? 401 : 404 });
  }, async () => {});
  assert.deepEqual(calls, ["fixture", "/healthz", "/api/state", "/api/google", "/api/photon/webhook",
    "/api/primitive/webhook", "watch"]);
  assert.equal(result.online, true);
  assert.equal(result.monitor, "already running");
});

test("a public private API cannot pass the smoke checks", async () => {
  const result = await service(target, "recover", { ...api, get: () => live }, () => new Response("ok"));
  assert.equal(result.online, false);
  assert.equal(result.failed, "/api/state");
});

test("status distinguishes a healthy app from a missing monitor without starting it", async () => {
  const result = await service(target, "status", {
    ...api, get: () => live,
    watch(id, options) {
      assert.equal(id, target.id);
      assert.equal(options.startIfMissing, false);
      return null;
    },
  }, (url, options) => url.pathname === "/healthz" ? new Response("ok")
    : new Response(null, { status: options.method === "POST" ? 401 : 404 }), never);
  assert.equal(result.online, true);
  assert.equal(result.monitor, "missing");
});

test("recovery tolerates a port opening before the workers and never repeats a webhook", async () => {
  let checks = 0, waits = 0, posts = 0;
  const result = await service(target, "recover", {
    ...api, get: () => live, watch: () => ({ created: true }),
  }, (url, opts) => {
    if (url.pathname === "/healthz") return ++checks <= 2
      ? new Response("warming", { status: 503 }) : new Response("ok");
    if (opts.method === "POST") posts++;
    return new Response(null, { status: opts.method === "POST" ? 401 : 404 });
  }, () => waits++);
  assert.equal(result.monitor, "started");
  assert.equal(waits, 2);
  assert.equal(posts, 2);
});

test("recovery fails closed after bounded startup checks", async () => {
  let checks = 0;
  const result = await service(target, "recover", { ...api, get: () => live }, () => {
    checks++;
    return new Response(null, { status: 502 });
  }, () => {});
  assert.equal(checks, 31);
  assert.equal(result.online, false);
  assert.equal(result.failed, "/healthz");
});
