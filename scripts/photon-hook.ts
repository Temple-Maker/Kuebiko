// Create a dedicated signed webhook for this demo, or disable only the one we created.
import { Photon } from "@photon-ai/api";
import { readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
const projectId = process.env.PHOTON_PROJECT_ID;
const apiKey = process.env.PHOTON_API_KEY;
if (!projectId || !apiKey) throw Error("Missing Photon project or API key.");
const client = new Photon({
  headers: {
    Authorization: "Bearer " + apiKey,
    "Photon-Version": "2026-07-01",
  },
});
const projects = client.projects;
const url = new URL("/api/photon/webhook", process.env.APP_URL);
if (url.protocol !== "https:")
  throw Error("Set APP_URL to public HTTPS first.");
function save(values: Record<string, string>) {
  let data = readFileSync(".env", "utf8");
  for (const [key, value] of Object.entries(values)) {
    const re = new RegExp("^" + key + "=.*$", "m");
    data = re.test(data)
      ? data.replace(re, key + "=" + value)
      : data + "\n" + key + "=" + value + "\n";
  }
  writeFileSync(".env", data, { mode: 0o600 });
}
try {
  const destinationId = process.env.PHOTON_HOOK_ID;
  if (process.argv.includes("--disable")) {
    if (!destinationId) throw Error();
    await projects.updateWebhookDestination({
      path: { projectId, destinationId },
      body: { status: "disabled" },
    });
    save({ PHOTON_HOOK_ID: "", PHOTON_WEBHOOK_SECRET: "", PHOTON_MOCK: "1" });
    console.log("Disabled the Kuebiko webhook.");
  } else if (!destinationId && !process.env.PHOTON_WEBHOOK_SECRET) {
    const { destination, signingSecret } =
      await projects.createWebhookDestination({
        path: { projectId },
        headers: { idempotencyKey: randomUUID() },
        body: {
          name: "Kuebiko synthetic demo",
          apiVersion: "2026-07-01",
          enabledEvents: ["message.received"],
          url: url.href,
        },
      });
    if (!signingSecret) throw Error();
    save({
      PHOTON_WEBHOOK_SECRET: signingSecret,
      PHOTON_HOOK_ID: destination.destinationId,
      PHOTON_MOCK: "0",
    });
    console.log(
      "Created the project webhook. Only paired test messages are accepted.",
    );
  } else console.log("Existing webhook configuration preserved.");
} catch (e) {
  console.error(
    "Photon webhook setup failed.",
    (e as { status?: number }).status || "Check project permissions.",
  );
  process.exitCode = 1;
}
