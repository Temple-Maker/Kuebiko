import { acceptContactEmail } from "@/lib/personal/incoming";
import { config } from "@/lib/config";
import { verifyPrimitiveSignature } from "@/lib/adapters/webhooks";
import { recordInboundEmail } from "@/lib/adapters/primitive";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const raw = await req.text();
  if (
    !verifyPrimitiveSignature(
      config.primitive.webhookSecret,
      req.headers.get("primitive-signature"),
      raw,
    )
  )
    return new Response("bad signature", { status: 401 });

  let event: { delivery?: { endpoint_id?: unknown } | null } | null;
  try {
    event = JSON.parse(raw);
  } catch {
    return new Response("invalid JSON", { status: 400 });
  }

  // Several endpoints can share a signing secret. Check the signed body.
  const endpointId = process.env.PRIMITIVE_ENDPOINT_ID;
  if (endpointId && event?.delivery?.endpoint_id !== endpointId)
    return new Response("wrong endpoint", { status: 403 });

  if (!await acceptContactEmail(event)) await recordInboundEmail(event);
  return Response.json({ ok: true });
}
