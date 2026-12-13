// Photon inbound: "pay the electric bill", "yes 3fa9c1", "status".
import { config } from "@/lib/config";
import { verifyStandardWebhook } from "@/lib/adapters/webhooks";
import {
  recordPhotonInbound,
  sendPhoton,
  type PhotonEvent,
} from "@/lib/adapters/photon";
import { handleInboundText } from "@/lib/inbound";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const raw = await req.text();
  if (!verifyStandardWebhook(config.photon.webhookSecret, req.headers, raw))
    return new Response("bad signature", { status: 401 });
  const payload = JSON.parse(raw) as PhotonEvent;
  const text = recordPhotonInbound(payload);
  if (text)
    await sendPhoton(
      await handleInboundText(text, "photon", {
        sentAt: payload.data?.object?.createdAt,
      }),
      "reply-" + req.headers.get("webhook-id"),
    );
  return Response.json({ ok: true });
}
