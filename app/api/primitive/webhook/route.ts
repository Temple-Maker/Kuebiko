// Primitive inbound email: store it for the agent (check_inbox), and accept "yes <id>" approvals by email.
import { config } from "@/lib/config";
import { verifyPrimitiveSignature, parseApprovalReply } from "@/lib/adapters/webhooks";
import { recordInboundEmail, type PrimitiveEvent } from "@/lib/adapters/primitive";
import { decide } from "@/lib/trust/approvals";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const raw = await req.text();
  if (!config.primitive.mock && !verifyPrimitiveSignature(config.primitive.webhookSecret, req.headers.get("primitive-signature"), raw))
    return new Response("bad signature", { status: 401 });
  const body = recordInboundEmail(JSON.parse(raw) as PrimitiveEvent);
  const reply = body ? parseApprovalReply(body) : undefined;
  if (reply?.id) decide(reply.id, reply.approve, "email");
  return Response.json({ ok: true });
}
