import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { parseApprovalReply, verifyPrimitiveSignature, verifyStandardWebhook } from "@/lib/adapters/webhooks";

describe("Standard Webhooks (Photon)", () => {
  const key = crypto.randomBytes(24);
  const secret = `whsec_${key.toString("base64")}`;
  const body = JSON.stringify({ type: "message.received" });
  const ts = String(Math.floor(Date.now() / 1000));
  const sig = crypto.createHmac("sha256", key).update(`msg_1.${ts}.${body}`).digest("base64");
  const headers = (s: string, t = ts) => new Headers({ "webhook-id": "msg_1", "webhook-timestamp": t, "webhook-signature": `v1,${s}` });

  it("accepts a valid signature", () => expect(verifyStandardWebhook(secret, headers(sig), body)).toBe(true));
  it("rejects a tampered body", () => expect(verifyStandardWebhook(secret, headers(sig), body + " ")).toBe(false));
  it("rejects an old timestamp", () => expect(verifyStandardWebhook(secret, headers(sig, "1000"), body)).toBe(false));
});

describe("Primitive signature", () => {
  const secret = "s3cret";
  const body = "{}";
  const t = String(Math.floor(Date.now() / 1000));
  const v1 = crypto.createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
  it("accepts a valid signature", () => expect(verifyPrimitiveSignature(secret, `t=${t},v1=${v1}`, body)).toBe(true));
  it("rejects a wrong one", () => expect(verifyPrimitiveSignature(secret, `t=${t},v1=${"0".repeat(64)}`, body)).toBe(false));
  it("rejects a missing header", () => expect(verifyPrimitiveSignature(secret, null, body)).toBe(false));
});

describe("approval replies", () => {
  it("parses yes with an id", () => expect(parseApprovalReply("yes 3fa9c1")).toEqual({ approve: true, id: "3fa9c1" }));
  it("parses no", () => expect(parseApprovalReply("No")).toEqual({ approve: false, id: undefined }));
  it("ignores other text", () => expect(parseApprovalReply("pay the electric bill")).toBeUndefined());
});
