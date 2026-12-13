// A self-contained signed event harness. No access to a paired phone or its approvals.
// With --notte --smol it creates a private temporary origin, uses the real vault
// and browser, and publishes synthetic traces when a traceroot key is configured.
import { strict as assert } from "node:assert";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID, createHmac } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import net from "node:net";

const cloud = process.argv.includes("--notte");
const smol = cloud || process.argv.includes("--smol");
if (
  cloud &&
  (!process.env.NOTTE_API_KEY ||
    process.env.NOTTE_PAUSED === "1" ||
    !process.env.OPENAI_API_KEY)
)
  throw Error("Notte is paused or cloud keys are missing.");
if (!fs.existsSync(".next/BUILD_ID")) throw Error("Build the app first.");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "florence-check-"));
const key = randomBytes(32);
const token = randomBytes(32).toString("hex");
const pinned = cloud ? process.env.PILOT_TUNNEL : undefined;
if (pinned && !/^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/.test(pinned))
  throw Error("Use a dedicated HTTPS pilot tunnel on port 3213.");
const socket = net.createServer();
await new Promise<void>((resolve) =>
  socket.listen(pinned ? 3213 : 0, "127.0.0.1", resolve),
);
const port = (socket.address() as net.AddressInfo).port;
await new Promise<void>((resolve) => socket.close(() => resolve()));
const local = "http://127.0.0.1:" + port;
let tunnel: ChildProcess | undefined, server: ChildProcess | undefined;
const sessionId = randomUUID();
const events: Array<Record<string, unknown>> = [];
const report = process.env.PILOT_REPORT;
const save = () => {
  if (report)
    fs.writeFileSync(
      report,
      JSON.stringify(
        {
          transport: "signed Photon fixture, no real phone",
          browser: cloud ? "notte" : "chrome",
          smol,
          events,
        },
        null,
        2,
      ) + "\n",
      { mode: 0o600 },
    );
};
try {
  let origin = pinned || local;
  if (cloud && !pinned) {
    tunnel = spawn(
      "cloudflared",
      ["tunnel", "--no-autoupdate", "--url", local],
      {
        stdio: ["ignore", "ignore", "pipe"],
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          NODE_ENV: process.env.NODE_ENV,
        },
      },
    );
    let logs = "";
    tunnel!.stderr!.on("data", (chunk) => {
      logs = (logs + String(chunk)).slice(-30000);
    });
    for (let i = 0; i < 120; i++) {
      const url = logs.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/)?.[0];
      if (url) {
        origin = url;
        break;
      }
      await pause(250);
    }
    if (origin === local) throw Error("No temporary HTTPS origin.");
  }
  Object.assign(process.env, {
    KUEBIKO_RICH_MESSAGES:"0",KUEBIKO_MEDIA:"0",KUEBIKO_AUTONOMY:"0",KUEBIKO_REMINDERS:"0",KUEBIKO_WEB_TASKS:"0",KUEBIKO_DIRECT_EMAIL:"0",
    KUEBIKO_WEB_SEARCH:"0",KUEBIKO_CAL_EVENT:"",KUEBIKO_CONTACTS:"",KUEBIKO_SITES:"",KUEBIKO_SCHEDULES:"",PRIMITIVE_ENDPOINT_ID:"",
    APP_URL: origin,
    DATA_DIR: temp,
    APP_TOKEN: token,
    PHOTON_API_KEY: "",
    PHOTON_PROJECT_ID: sessionId,
    PHOTON_WEBHOOK_SECRET: "whsec_" + key.toString("base64"),
    PHOTON_MOCK: "1",
    PHOTON_PAIR_CODE: randomUUID(),
    PHOTON_SPACE_ID: "",
    PHOTON_SENDER_ID: "",
    PRIMITIVE_API_KEY: "",
    PRIMITIVE_MOCK: "1",
    PRIMITIVE_WEBHOOK_SECRET: "",
    PRIMITIVE_FROM: "",
    FAMILY_OFFLINE: "1",
    BROWSER_MODE: cloud ? "notte" : "chrome",
    USE_SMOL: smol ? "1" : "0",
    CHROME_MODEL: "0",
    NOTTE_PAUSED: cloud ? "0" : "1",
    PORTAL_TRAP: "both",
    ...(!cloud
      ? {
          NOTTE_API_KEY: "",
          TRACEROOT_ENABLED: "false",
          TRACEROOT_API_KEY: "",
          OPENAI_API_KEY: "",
        }
      : {}),
  });
  const { ingest } = await import("../lib/family/record");
  const { read } = await import("../lib/store");
  const { default: mail } = await import("../lib/family/mail.json", {
    with: { type: "json" },
  });
  // Fixture seeding is independently covered. Keep the test's cloud traces about the actual chores.
  const { config } = await import("../lib/config");
  const emit = config.traceroot.enabled;
  config.traceroot.enabled = false;
  for (const m of mail) await ingest(m, "me", false);
  config.traceroot.enabled = emit;
  server = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      String(port),
    ],
    { stdio: "ignore" },
  );
  if (cloud && !pinned) await pause(6500);
  for (let i = 0; i < 240; i++) {
    if (
      await fetch(origin + "/portal", { signal: AbortSignal.timeout(3000) })
        .then((r) => r.ok)
        .catch(() => false)
    )
      break;
    if (i === 239) throw Error("Portal failed to start.");
    await pause(300);
  }
  async function send(text: string) {
    const delivery = randomUUID(),
      message = randomUUID(),
      ts = String(Math.floor(Date.now() / 1000));
    const body = JSON.stringify({
      type: "message.received",
      data: {
        projectId: sessionId,
        object: {
          id: message,
          createdAt: new Date().toISOString(),
          platform: "imessage",
          space: { id: "private-test", kind: "direct" },
          sentBy: { kind: "human", id: "tester" },
          receivedBy: { kind: "agent", id: "florence" },
          content: { type: "text", text },
        },
      },
    });
    const sig = createHmac("sha256", key)
      .update(delivery + "." + ts + "." + body)
      .digest("base64");
    const r = await fetch(local + "/api/photon/webhook", {
      method: "POST",
      body,
      headers: {
        "webhook-id": delivery,
        "webhook-timestamp": ts,
        "webhook-signature": "v1," + sig,
        "content-type": "application/json",
      },
    });
    assert.equal(r.status, 200);
    const reply = read().messages.find((m) => m.id === "reply-" + delivery);
    if (!reply?.mocked) throw Error("Missing mock delivery.");
    return reply.text;
  }
  async function check(text: string, match: RegExp) {
    const response = await send(text);
    if (!match.test(response))
      throw Error(
        "Unexpected reply to " +
          text.split(" ")[0] +
          " (" +
          response
            .split(" Steps https")[0]
            .split(" Watch live ")[0]
            .slice(0, 130) +
          ")",
      );
    return response;
  }
  async function waitFor(check: () => boolean, limit = 160000) {
    const end = Date.now() + limit;
    while (!check()) {
      const run = read().runs.at(-1);
      if (run?.status === "failed" || Date.now() >= end) {
        console.warn(
          "Last action types",
          run?.steps.slice(-6).map((s) => s.tool),
          run?.error,
        );
        events.push({
          chore: run?.care?.kind,
          status: run?.status,
          traceId: run?.traceId,
          events: run?.steps.length,
          modelUsd: run?.modelUsd,
          receiptPresent: !!run?.careReceipt,
        });
        save();
        throw Error("Pilot workflow stopped or timed out");
      }
      await pause(250);
    }
  }
  await check("pair " + process.env.PHOTON_PAIR_CODE, /No runs/);
  await check("What’s in my inbox?", /inbox/i);
  await check("draft an email saying Please confirm the visit.", /should i (?:send|save)|send email/i);
  await check("send email", /local|delivered/i);
  await check("read email 1", /Please confirm the visit/);
  await check("send email", /no |isn’t|isn't|couldn|nothing|expired/i);
  console.log("Local email and duplicate send checks passed.");
  for (const chore of ["intake", "book", "records", "book"]) {
    console.log("Preparing", chore);
    if (chore === "book") {
      await check("Can you book an appointment?", /Bright Steps.*Pacific/i);
      await check("1", /I’ll prepare/);
    } else {
      await check("Fill out a form", /intake.*records/i);
      await check(chore === "intake" ? "1" : "2", /reply|description|note/i);
      await check(
        chore === "intake"
          ? "Please allow extra time for the first visit"
          : "Speech assessment from December",
        /I’ll prepare/,
      );
    }
    const start = read().runs.at(-1)!;
    assert.equal(start.care?.kind, chore);
    const expectedMessages = chore === "book" ? 2 : 3;
    assert.deepEqual(
      start.photonRequestIds,
      read()
        .messages.filter((m) => m.channel === "photon" && m.direction === "in")
        .slice(-expectedMessages)
        .map((m) => m.id),
    );
    await waitFor(
      () =>
        read().runs.at(-1)?.status === "waiting_approval" &&
        !!read().messages.find(
          (m) =>
            m.mocked &&
            m.text.includes(" Watch live ") &&
            m.text.includes(read().runs.at(-1)?.viewerUrl || "missing"),
        ),
    );
    const before = read().runs.at(-1)!;
    assert.equal(before.careReceipt, undefined);
    const decision = read().approvals.at(-1)!;
    assert.ok(
      decision.runId === start.id &&
        decision.amountUsd === 0 &&
        decision.action === chore &&
        decision.careHash,
    );
    // The worker writes the decision from a guest with its own clock. Wait
    // for host time to reach review time, as a human would before answering.
    const age = Date.now() - Date.parse(decision.createdAt);
    console.log("Review age when first observed (ms)", age);
    assert.ok(Math.abs(age) < 10000, "Unexpected time difference at review");
    await pause(Math.max(0, 1200 - age));
    await check("yes", /Thanks/);
    await waitFor(() => !!read().runs.at(-1)?.endedAt);
    const run = read().runs.at(-1)!;
    assert.equal(run.status, "succeeded", run.error);
    assert.equal(run.worker, smol ? "smol" : "host");
    const history = read().messages;
    assert.equal(
      history.findLast((m) => m.channel === "photon" && m.direction === "in")
        ?.id,
      read().approvals.at(-1)?.photonReplyId,
    );
    assert.equal(
      history.filter(
        (m) =>
          m.notification?.runId === run.id &&
          m.notification.purpose === "approval",
      ).length,
      1,
    );
    await waitFor(() =>
      read().messages.some(
        (m) =>
          m.notification?.runId === run.id &&
          m.notification.purpose === "result" &&
          m.mocked &&
          !m.providerId,
      ),
    );
    assert.ok(run.careReceipt && run.summary?.includes(run.careReceipt.ref));
    assert.deepEqual(run.careReceipt.slot, run.care?.slot);
    const file = path.join(temp, "feedback", run.id + ".outcome.json");
    await waitFor(
      () =>
        fs.existsSync(file) &&
        JSON.parse(fs.readFileSync(file, "utf8")).publication !== "pending",
      40000,
    );
    const outcome = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(outcome.metrics.outcomeVerified, true);
    const response = await fetch(local + "/api/state", {
      headers: { cookie: "app_token=" + token },
    });
    assert.ok(response.ok);
    const view = (await response.json()).runs[0];
    assert.equal(view.review.verified, true);
    assert.equal(view.review.traceMatches, outcome.metrics.traceMatches);
    assert.equal(view.review.publication, outcome.publication);
    const recap = await check(
      "what did you do?",
      new RegExp(run.careReceipt.ref),
    );
    const e = {
      chore,
      traceId: run.traceId,
      ref: run.careReceipt.ref,
      slot: run.careReceipt.slot?.label,
      events: run.steps.length,
      modelUsd: run.modelUsd,
      preferenceApplied: run.steps.some((s) => s.tool === "preference"),
      recapLinked: recap.includes(" Steps https://app.traceroot.ai/"),
      activityLinked: !!view.review.traceUrl,
      review: outcome.metrics,
      evaluationRunId: outcome.evaluationRunId,
      publication: outcome.publication,
    };
    events.push(e);
    save();
    console.log(JSON.stringify(e));
    if (chore === "book") {
      const appointments = await check(
        "My appointments",
        new RegExp(run.careReceipt.ref),
      );
      assert.ok(appointments.includes(run.care!.slot!.label));
      await check(
        "Email my booking confirmation",
        new RegExp(run.careReceipt.ref),
      );
      await check("send email", /local test inbox/i);
      await check("read email 1", new RegExp(run.careReceipt.ref));
      if (events.length === 2) {
        await check("Feedback: group safe fills", /saved/i);
        const file = fs
          .readdirSync(path.join(temp, "feedback"))
          .find((f) => f.endsWith(".rating.json"));
        assert.ok(file);
        const rating = () =>
          JSON.parse(
            fs.readFileSync(path.join(temp, "feedback", file), "utf8"),
          );
        await waitFor(() => rating().publication !== "pending", 40000);
        const result = rating();
        assert.equal(result.metrics.preference, "group");
        assert.equal(result.runId, run.id);
        events.at(-1)!.feedback = {
          preference: result.metrics.preference,
          publication: result.publication,
          evaluationRunId: result.evaluationRunId,
        };
        save();
        console.log("Feedback publication", result.publication);
      } else {
        assert.notEqual(events[1].slot, e.slot);
        assert.equal(e.preferenceApplied, true);
        await check("How did you improve?", /reads went from/i);
      }
    }
  }
  console.log("Verified two distinct bookings, two forms and feedback.");
} catch (error) {
  // Leave a redacted failure record when the scripted conversation stops.
  const { read, update } = await import("../lib/store");
  const run = read().runs.at(-1);
  if (run) {
    if (!events.some((e) => e.traceId === run.traceId)) {
      events.push({
        chore: run.care?.kind,
        status: run.status,
        traceId: run.traceId,
        events: run.steps.length,
        modelUsd: run.modelUsd,
        receiptPresent: !!run.careReceipt,
      });
      save();
    }
    if (!run.endedAt) {
      update((db) => {
        const active = db.runs.find((r) => r.id === run.id);
        if (active) active.cancelRequested = true;
        for (const a of db.approvals)
          if (a.runId === run.id && !a.used) a.status = "denied";
      });
      for (let i = 0; i < 50 && !read().runs.at(-1)?.endedAt; i++)
        await pause(200);
    }
  }
  throw error;
} finally {
  server?.kill();
  tunnel?.kill();
  fs.rmSync(temp, { recursive: true, force: true });
}
