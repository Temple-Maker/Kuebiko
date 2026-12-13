// Signature checks for inbound webhooks. Small and dependency-free so they are easy to test.
import crypto from "node:crypto";

const safeEqual = (a: string, b: string) => Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Standard Webhooks (used by Photon): base64 HMAC-SHA256 over `${id}.${timestamp}.${body}`, secret "whsec_<base64>". */
export function verifyStandardWebhook(secret: string, headers: Headers, rawBody: string, toleranceSec = 300): boolean {
  const msgId = headers.get("webhook-id");
  const ts = headers.get("webhook-timestamp");
  const sigs = headers.get("webhook-signature");
  if (!secret || !msgId || !ts || !sigs) return false;
  if (!/^\d+$/.test(ts) || Math.abs(Date.now() / 1000 - Number(ts)) > toleranceSec) return false;
  const key = Buffer.from(secret.replace(/^whsec_/, ""), "base64");
  const expected = crypto.createHmac("sha256", key).update(`${msgId}.${ts}.${rawBody}`).digest("base64");
  return sigs.split(" ").some((s) => s.startsWith("v1,") && safeEqual(s.split(",")[1] ?? "", expected));
}

/** Primitive: header `Primitive-Signature: t=<unix>,v1=<hex HMAC-SHA256 of "<t>.<rawBody>">`. */
export function verifyPrimitiveSignature(secret: string, header: string | null, rawBody: string, toleranceSec = 300): boolean {
  if (!secret || !header) return false;
  const parts = Object.fromEntries(header.split(",").map((p) => p.trim().split("=") as [string, string]));
  if (!parts.t || !parts.v1) return false;
  if (!/^\d+$/.test(parts.t) || Math.abs(Date.now() / 1000 - Number(parts.t)) > toleranceSec) return false;
  const expected = crypto.createHmac("sha256", secret).update(`${parts.t}.${rawBody}`).digest("hex");
  return safeEqual(parts.v1, expected);
}

/** "yes 3fa9c1" / "no 3fa9c1" / "approve" → decision. Used by both Photon and email replies. */
export function parseApprovalReply(text: string): { approve: boolean; id?: string } | undefined {
  const m = text.trim().match(/^(yes|y|approve|ok|no|n|deny|reject)(?:\s+([a-f0-9]{6}))?[.!]?$/i);
  if (!m) return undefined;
  return { approve: /^(yes|y|approve|ok)$/i.test(m[1]), id: m[2] };
}
