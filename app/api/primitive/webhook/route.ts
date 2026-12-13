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

  let event: unknown;
  try {
    event = JSON.parse(raw);
  } catch {
    return new Response("invalid JSON", { status: 400 });
  }
  await recordInboundEmail(event);
  return Response.json({ ok: true });
}
