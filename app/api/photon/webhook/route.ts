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
  let payload: PhotonEvent;
  try {
    payload = JSON.parse(raw);
  } catch {
    return new Response("invalid JSON", { status: 400 });
  }
  if (!payload || typeof payload !== "object")
    return new Response("invalid event", { status: 400 });
  const text = recordPhotonInbound(payload);
  if (text)
    await sendPhoton(
      await handleInboundText(text, "photon", {
        sentAt: payload.data?.object?.createdAt,
        photonId: payload.data?.object?.id,
      }),
      "reply-" + req.headers.get("webhook-id"),
      { replyTo: payload.data?.object?.id },
    );
  return Response.json({ ok: true });
}
