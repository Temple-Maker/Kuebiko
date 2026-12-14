// Launch only with a dedicated service directory, an empty environment
// populated from the test allowlist, and a synthetic record seeded offline.
import fs from "node:fs";
import path from "node:path";
import { createServer } from "node:http";
import { configuredTester } from "../lib/adapters/tester-route";
import { receiveTester } from "../lib/adapters/tester";
import { config } from "../lib/config";
import { startReminderTimer } from "../lib/personal/timer";
const t = configuredTester();
const home = path.dirname(process.cwd());
if (
  !t ||
  process.env.FLORENCE_TEST_WORKER !== "1" ||
  config.dataDir !== path.join(home, "data") ||
  t.socket !== path.join(home, "phone.sock") ||
  !fs.existsSync(path.join(home, "tester-only")) ||
  fs.statSync(home).mode & 0o077 ||
  config.photon.mock ||
  !config.photon.webhookSecret ||
  config.photon.spaceId ||
  process.env.PHOTON_SENDER_ID ||
  process.env.PHOTON_PAIR_CODE ||
  config.primitive.apiKey ||
  process.env.GOOGLE_PHONE_CONFIG ||
  process.env.KUEBIKO_GOOGLE ||
  process.env.APP_TOKEN
)
  throw Error("Isolated tester configuration required");
process.umask(0o077);
const server = createServer(async (req, res) => {
  if (req.method !== "POST" || req.url !== "/inbound")
    return res.writeHead(404).end();
  const headers = new Headers();
  for (const key of ["webhook-timestamp", "webhook-signature", "webhook-id"]) {
    const value = req.headers[key];
    if (typeof value !== "string") return res.writeHead(401).end();
    headers.set(key, value);
  }
  try {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const part of req) {
      size += part.length;
      if (size > 1_048_576) return res.writeHead(413).end();
      parts.push(part);
    }
    res
      .writeHead(
        await receiveTester(Buffer.concat(parts).toString("utf8"), headers),
      )
      .end();
  } catch {
    res.writeHead(500).end();
  }
});
server.listen(t.socket, () => {
  fs.chmodSync(t.socket, 0o600);
  startReminderTimer();
});
process.once("SIGTERM", () => server.close(() => process.exit(0)));
