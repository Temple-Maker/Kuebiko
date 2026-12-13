import { config } from "@/lib/config";
import { verifyPrimitiveSignature } from "@/lib/adapters/webhooks";
import { recordInboundEmail } from "@/lib/adapters/primitive";

export async function POST(req:Request) {
  const raw=await req.text();
  if(!verifyPrimitiveSignature(config.primitive.webhookSecret,req.headers.get("primitive-signature"),raw))
    return new Response("bad signature",{status:401});
  await recordInboundEmail(JSON.parse(raw));
  return Response.json({ok:true});
}
