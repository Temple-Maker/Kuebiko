import { consumeRehearsal } from "@/lib/adapters/field-rehearsal";
import { handleReaction } from "@/lib/adapters/reaction-handler";
// Photon inbound: "pay the electric bill", "yes 3fa9c1", "status".
import { config } from "@/lib/config";
import { verifyStandardWebhook } from "@/lib/adapters/webhooks";
import {
  recordPhotonInbound,
  sendPhoton,
  type PhotonEvent,
} from "@/lib/adapters/photon";
import { receiveMedia } from "@/lib/adapters/photon-media";
import { photonThreadReference } from "@/lib/adapters/photon-rich";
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
  // The optional, one-use rehearsal never records the correction as chat.
  // Only the exact signed reply to its dedicated simulation qualifies.
  if (
    await consumeRehearsal(payload, async (digits) => {
      const { applyReplica } = await import("@/lib/autonomy/field-copy");
      return applyReplica(digits);
    })
  )
    return Response.json({ ok: true });
  const replyKey = "reply-" + req.headers.get("webhook-id");
  const rich = process.env.KUEBIKO_RICH_MESSAGES === "1";
  const content = payload.data?.object?.content;
  if (content?.type === "reaction") {
    await handleReaction(payload, "webhook");
  } else if (
    content?.type === "attachment" ||
    content?.type === "voice" ||
    content?.type === "group"
  ) {
    const result = await receiveMedia(payload);
    if (result)
      await sendPhoton(result.text, replyKey, {
        replyTo: result.replyTo,
        privateKind: "media",
      });
  } else {
    const text = recordPhotonInbound(payload);
    if (text) {
      const thread = rich ? photonThreadReference(payload) : undefined;
      const source = payload.data?.object?.id;
      const reply = await handleInboundText(text, "photon", {
        sentAt: payload.data?.object?.createdAt,
        photonId: source,
        parentMessageId: payload.data?.object?.parentMessageId,
      });
      await sendPhoton(reply, replyKey, {
        replyTo: rich ? thread?.messageId : source,
      });
    }
  }
  return Response.json({ ok: true });
}
