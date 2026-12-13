import { expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import { config } from "@/lib/config";
import { read } from "@/lib/store";
import { POST } from "@/app/api/photon/webhook/route";
import crypto from "node:crypto";

it("requires a signed human message in the paired space and ignores redelivery", async () => {
  const key = crypto.randomBytes(24);
  config.dataDir = fs.mkdtempSync(os.tmpdir() + "/kuebiko-msg-");
  Object.assign(config.photon, {
    projectId: "demo",
    spaceId: "parent",
    webhookSecret: "whsec_" + key.toString("base64"),
    mock: true,
  });
  const ts = String(Math.floor(Date.now() / 1000));
  function post(space: string, signed = true) {
    const body = JSON.stringify({
      type: "message.received",
      data: {
        projectId: "demo",
        object: {
          id: "event1",
          platform: "imessage",
          space: { id: space, kind: "direct" },
          receivedBy: { id: "florence" },
          sentBy: { kind: "human", id: "parent" },
          content: { type: "text", text: "status" },
        },
      },
    });
    const sig = crypto
      .createHmac("sha256", key)
      .update("m." + ts + "." + body)
      .digest("base64");
    return POST(
      new Request("http://localhost", {
        method: "POST",
        body,
        headers: signed
          ? {
              "webhook-id": "m",
              "webhook-timestamp": ts,
              "webhook-signature": "v1," + sig,
            }
          : {},
      }),
    );
  }
  expect((await post("parent", false)).status).toBe(401);
  await post("someone-else");
  expect(read().messages).toHaveLength(0);
  await post("parent");
  await post("parent");
  expect(read().messages.map((m) => m.direction)).toEqual(["in", "out"]);
});
