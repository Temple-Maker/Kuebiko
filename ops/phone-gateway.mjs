import { createServer, request } from "node:http";
import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";

const photon = "/api/photon/webhook";
const primitive = "/api/primitive/webhook";
const photonHeaders = ["webhook-id", "webhook-timestamp", "webhook-signature"];
const maxBody = 1_048_576;

// This is only a replay cutoff. The app verifies the original signed bytes.
// Photon preserves the source receipt time across replay, even if the
// delivery itself has a fresh webhook-timestamp. Older payloads lack it.
function outsideWindow(body, since, now) {
  let event;
  try {
    event = JSON.parse(body.toString("utf8"));
  } catch {
    return false;
  }
  if (event?.type !== "message.received") return false;
  const message = event.data?.object;
  const times = [message?.createdAt, message?.timestamps?.receivedAt].filter(
    (value) => value !== undefined,
  );
  const floor = Math.max(since, now - 300_000);
  return !times.length || times.some((value) => {
    const at = typeof value === "string" ? Date.parse(value) : NaN;
    return !(at >= floor && at <= now + 30_000);
  });
}

// Never follow redirects or expose a Next error page, cookies or app data.
function status(options, timeout, body) {
  return new Promise((resolve) => {
    const req = request({ ...options, agent: false }, (response) => {
      response.resume();
      resolve(response.statusCode);
    });
    const timer = setTimeout(() => req.destroy(), timeout);
    req.once("close", () => clearTimeout(timer));
    req.once("error", () => resolve(503));
    req.end(body);
  });
}

export function freshLedger(path, now, stat = lstatSync) {
  try {
    const st = stat(path);
    return st.isFile() && st.uid === 0 && !(st.mode & 0o022) &&
      st.mtimeMs <= now + 1000 && now - st.mtimeMs <= 45000;
  } catch {
    return false;
  }
}

export function createGateway({ since, socket, ownerPort = 3212, now = Date.now, ledger }) {
  if (!Number.isSafeInteger(since) || since < 1_000_000_000_000)
    throw Error("Set FLORENCE_SINCE_MS to the cutover time in epoch milliseconds.");
  if (!socket || !isAbsolute(socket))
    throw Error("Set FLORENCE_TEST_SOCKET to the absolute tester socket path.");

  const owner = { host: "127.0.0.1", port: ownerPort };
  return createServer({ headersTimeout: 10_000, requestTimeout: 30_000 }, async (req, res) => {
    const path = req.url;
    function reply(code, text = "") {
      res.writeHead(code, {
        "cache-control": "no-store",
        "content-type": "text/plain; charset=utf-8",
      }).end(text);
    }
    try {
      if (req.method === "GET" && path === "/healthz") {
        if (ledger && !freshLedger(ledger, now())) return reply(503, "unavailable");
        const [app, tester] = await Promise.all([
          status({ ...owner, path: "/api/state", method: "GET" }, 3_000),
          status({ socketPath: socket, path: "/inbound", method: "POST" }, 3_000),
        ]);
        return app === 401 && tester === 401 ? reply(200, "ok") : reply(503, "unavailable");
      }
      if (req.method !== "POST" || (path !== photon && path !== primitive))
        return reply(404);

      // Reject large requests without retaining them. Drain a bounded tail
      // before closing so the sender can read a 413 instead of an EPIPE.
      const oversized = Number(req.headers["content-length"]) > maxBody;
      const chunks = [];
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > maxBody + 65536) {
          res.setHeader("connection", "close");
          req.resume();
          return reply(413);
        }
        if (!oversized && size <= maxBody) chunks.push(chunk);
      }
      if (oversized || size > maxBody) return reply(413);
      const body = Buffer.concat(chunks, size);
      const headers = { "content-type": "application/json", "content-length": size };
      for (const key of path === photon ? photonHeaders : ["primitive-signature"]) {
        if (req.headers[key]) headers[key] = req.headers[key];
      }
      if (path === photon && photonHeaders.every((key) => headers[key]) &&
          outsideWindow(body, since, now())) return reply(204);

      // A tester turn can take up to 120 s. No automatic retry of a POST.
      const code = await status({ ...owner, path, method: "POST", headers }, 150_000, body);
      reply(code >= 200 && code < 600 ? code : 503);
    } catch {
      if (!res.headersSent) reply(503, "unavailable");
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.GATEWAY_PORT ?? "8080");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error("Invalid GATEWAY_PORT");
  createGateway({
    since: Number(process.env.FLORENCE_SINCE_MS),
    socket: process.env.FLORENCE_TEST_SOCKET,
    ledger: process.env.FLORENCE_LEDGER_READY,
  }).listen(port, process.env.GATEWAY_HOST || "127.0.0.1");
}
