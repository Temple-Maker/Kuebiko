import { test } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer, request } from "node:http";
import { createGateway, freshLedger } from "./phone-gateway.mjs";

const now = Date.parse("2026-12-14T12:00:00Z");
const iso = (ms) => new Date(now + ms).toISOString();
const photon = "/api/photon/webhook";
const primitive = "/api/primitive/webhook";
const signed = {
  "webhook-id": "fixture",
  "webhook-timestamp": String(now / 1000),
  "webhook-signature": "v1,fixture v1,another",
};
const message = (createdAt, receivedAt) => JSON.stringify({
  type: "message.received", data: { object: { createdAt, timestamps: { receivedAt } } },
});

async function start(t, server, ...args) {
  server.listen(...args);
  await once(server, "listening");
  t.after(() => new Promise((done) => server.close(done)));
  return server.address().port;
}

async function fixture(t, since = now - 60_000, ledger) {
  const socket = "/tmp/florence-" + randomUUID() + ".sock";
  const calls = [];
  const health = { app: 401, tester: 401 };
  const port = await start(t, createServer(async (req, res) => {
    if (req.url === "/api/state" && req.method === "GET" && !req.headers.cookie)
      return res.writeHead(health.app).end("internal");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    calls.push({ path: req.url, headers: req.headers, body: Buffer.concat(chunks) });
    const complete = req.url === photon
      ? Object.keys(signed).every((key) => req.headers[key])
      : req.headers["primitive-signature"];
    res.writeHead(complete ? 200 : 401, { "set-cookie": "private=1" }).end("internal");
  }), 0, "127.0.0.1");
  await start(t, createServer((req, res) => {
    const probe = req.url === "/inbound" && req.method === "POST" && !req.headers["webhook-id"];
    res.writeHead(probe ? health.tester : 404).end("internal");
  }), socket);
  const gateway = createGateway({ since, socket, ownerPort: port, now: () => now, ledger });
  const gatewayPort = await start(t, gateway, 0, "127.0.0.1");
  function send(path, body = "", headers = signed, method = "POST") {
    return new Promise((resolve, reject) => {
      const req = request({ method, path, host: "127.0.0.1", port: gatewayPort, headers, agent: false },
        async (res) => {
          const chunks = [];
          for await (const chunk of res) chunks.push(chunk);
          assert.equal(res.headers["set-cookie"], undefined);
          resolve([res.statusCode, Buffer.concat(chunks).toString()]);
        });
      req.on("error", reject);
      if (Array.isArray(body)) body.forEach((chunk) => req.write(chunk));
      req.end(Array.isArray(body) ? undefined : body);
    });
  }
  return { send, calls, health };
}

test("refuses missing cutover, seconds or a relative tester socket", () => {
  for (const since of [NaN, undefined, 0, now / 1000, now + 0.5])
    assert.throws(() => createGateway({ since, socket: "/tmp/test" }));
  assert.throws(() => createGateway({ since: now, socket: "file" }));
});

test("reports only combined health and fails closed for an exposed app or tester", async (t) => {
  const { send, health, calls } = await fixture(t);
  const probe = () => send("/healthz", "", { cookie: "fake", ...signed }, "GET");
  assert.deepEqual(await probe(), [200, "ok"]);
  health.app = 200;
  assert.deepEqual(await probe(), [503, "unavailable"]);
  health.app = 401;
  health.tester = 500;
  assert.deepEqual(await probe(), [503, "unavailable"]);
  assert.deepEqual(calls, []);
});

test("matches exact webhook methods and paths only", async (t) => {
  const { send, calls } = await fixture(t);
  for (const path of ["/", "/portal", "/api/state", "/inbound", "/healthz", photon + "/",
    photon + "?x", "/api/photon/../photon/webhook", "//api/photon/webhook", primitive + "%2f"])
    assert.deepEqual(await send(path), [404, ""]);
  for (const path of [photon, primitive, "/healthz?details=1"])
    assert.deepEqual(await send(path, "", {}, "GET"), [404, ""]);
  assert.deepEqual(calls, []);
});

test("missing, writable or old ledger stamp fails readiness without blocking liveness", async t => {
  const { send } = await fixture(t, now - 1000, "/missing-" + randomUUID());
  assert.deepEqual(await send("/healthz", "", {}, "GET"), [503, "unavailable"]);
  assert.deepEqual(await send("/_gateway-live", "", {}, "GET"), [404, ""]);
  const stamp = { uid: 0, mode: 0o644, isFile: () => true, mtimeMs: now };
  assert.equal(freshLedger("stamp", now, () => stamp), true);
  for (const props of [{ uid: 10002 }, { mode: 0o666 }, { isFile: () => false },
    { mtimeMs: now - 45001 }, { mtimeMs: now + 1001 }])
    assert.equal(freshLedger("stamp", now, () => ({ ...stamp, ...props })), false);
});

test("preserves bytes and only the provider's verification headers", async (t) => {
  const { send, calls } = await fixture(t);
  const raw = Buffer.from(' { "type": "other", "name": "café" }\r\n');
  const headers = { ...signed, "primitive-signature": "t=1,v1=test", cookie: "private",
    authorization: "private", "x-forwarded-host": "bad" };
  for (const path of [photon, primitive])
    assert.deepEqual(await send(path, [raw.subarray(0, 4), raw.subarray(4)], headers), [200, ""]);
  for (const [i, call] of calls.entries()) {
    assert.equal(call.path, [photon, primitive][i]);
    assert.deepEqual(call.body, raw);
    for (const name of Object.keys(headers)) {
      const keep = i === 0 ? name.startsWith("webhook-") : name === "primitive-signature";
      assert.equal(call.headers[name], keep ? headers[name] : undefined);
    }
  }
  assert.equal(calls.length, 2);
  assert.deepEqual(await send(photon, "{invalid"), [200, ""]); // App owns parsing errors.
});

test("fresh signatures never revive stale events, missing headers still reach verification", async (t) => {
  const { send, calls } = await fixture(t);
  for (const body of [message(iso(-60_001)), message(iso(0), iso(-60_001)),
    message(iso(30_001)), message(iso(0), iso(30_001)), message("bad"), message()])
    assert.deepEqual(await send(photon, body), [204, ""]);
  assert.deepEqual(calls, []);
  for (const body of [message(iso(-60_000)), message(iso(30_000)), message(iso(0), iso(-1)),
    message(undefined, iso(0))])
    assert.deepEqual(await send(photon, body), [200, ""]);
  assert.deepEqual(await send(photon, message(iso(-60_001)), {}), [401, ""]);
  assert.deepEqual(await send(primitive, "{}", {}), [401, ""]);
  assert.equal(calls.length, 6);
});

test("enforces five minutes after the initial cutover floor ages out", async (t) => {
  const { send, calls } = await fixture(t, now - 900_000);
  assert.deepEqual(await send(photon, message(iso(-300_001))), [204, ""]);
  assert.deepEqual(await send(photon, message(iso(-300_000))), [200, ""]);
  assert.equal(calls.length, 1);
});

test("caps sized and chunked bodies", async (t) => {
  const { send, calls } = await fixture(t);
  const full = Buffer.alloc(1_048_576, 32);
  assert.deepEqual(await send(photon, Buffer.concat([full, full.subarray(0, 1)])), [413, ""]);
  assert.deepEqual(await send(primitive, [full, "x"]), [413, ""]);
  assert.equal(calls.length, 0);
  assert.deepEqual(await send(photon, full), [200, ""]);
});
