import { test } from "node:test";
import assert from "node:assert/strict";
import { healthUrl, monitor } from "./phone-watch.mjs";
import { standby } from "./phone-supervisor.mjs";

test("standby checks after a boot with no live primary and carries no account credentials", async () => {
  const svc = standby();
  assert.equal(svc.uid, 10003);
  assert.deepEqual(Object.keys(svc.env).sort(), ["HOME", "NODE_ENV"]);
  let active = true, reads = 0;
  const waits = [];
  await assert.rejects(monitor(healthUrl("https://sample.smolmachines.com"), () => {}, async () => {
    reads++;
    return new Response("ok");
  }, async delay => {
    waits.push(delay);
    if (!active) throw Error("done");
    active = false;
  }, () => active), /done/);
  assert.deepEqual(waits, [60000, 300000]);
  assert.equal(reads, 1);
});

test("only probe the machine's exact public health path", () => {
  const host = "https://sample.smolmachines.com";
  assert.equal(healthUrl(host).href, host + "/healthz");
  for (const invalid of [host + "/api/state", host + "?token=x", host + ".invalid",
    "https://user@sample.smolmachines.com", "http://sample.smolmachines.com", host + ":8080"])
    assert.throws(() => healthUrl(invalid));
});

test("no credentials, no redirects, bounded failure cadence and clean recovery", async () => {
  const url = healthUrl("https://sample.smolmachines.com");
  const results = [], delays = [];
  const replies = [new Error("network"), new Response("ok", { status: 503 }),
    new Response("not ok"), new Response("ok")];
  await assert.rejects(monitor(url, x => results.push(x), async (path, options) => {
    assert.equal(path, url);
    assert.equal(options.redirect, "error");
    assert.equal(options.headers, undefined);
    const value = replies.shift();
    if (value instanceof Error) throw value;
    return value;
  }, async ms => {
    delays.push(ms);
    if (!replies.length) throw Error("finished");
  }), /finished/);
  assert.deepEqual(delays, [60000, 60000, 60000, 300000]);
  assert.deepEqual(results.map(r => r.failures), [1, 2, 3, 0]);
  assert.deepEqual(results.map(r => r.ok), [false, false, false, true]);
});
