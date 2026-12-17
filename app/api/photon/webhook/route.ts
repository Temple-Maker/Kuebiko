import { forwardTester } from "@/lib/adapters/tester-route";
import { welcomeContact } from "@/lib/adapters/photon-welcome";
import { consumeRehearsal } from "@/lib/adapters/field-rehearsal";
import { handleReaction } from "@/lib/adapters/reaction-handler";
// Photon inbound: "pay the electric bill", "yes 3fa9c1", "status".
import { config } from "@/lib/config";
import { verifyStandardWebhook } from "@/lib/adapters/webhooks";
import {
  recordPhotonInbound,
  sendPhoton,
  targetsPrivateMedia,
  type PhotonEvent,
} from "@/lib/adapters/photon";
import { receiveMedia, targetsIntake } from "@/lib/adapters/photon-media";
import {
  photonThreadReference,
  readReceiptTarget,
} from "@/lib/adapters/photon-rich";
import { markPhotonRead } from "@/lib/adapters/photon-read";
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
  if (await welcomeContact(payload, req.headers.get("webhook-id")))
    return Response.json({ ok: true });
  const tester = await forwardTester(payload, raw, req.headers);
  if (tester) return tester;
  // The optional, one-use rehearsal never records the correction as chat.
  // Only the exact signed reply to its dedicated simulation qualifies.
  if (
    await consumeRehearsal(
      payload,
      async (digits) => {
        const { applyReplica } = await import("@/lib/autonomy/field-copy");
        return applyReplica(digits);
      },
      req.headers.get("webhook-id") ?? undefined,
    )
  )
    return Response.json({ ok: true });
  const replyKey = "reply-" + req.headers.get("webhook-id");
  const rich = process.env.KUEBIKO_RICH_MESSAGES === "1";
  // Start the read receipt as soon as we accept a new signed message. It
  // runs alongside the task. Wait for its bounded attempt before replying
  // so even an instant answer doesn't overtake the receipt.
  let receipt: Promise<void> | undefined;
  const seen = (id: string) => {
    receipt = markPhotonRead(id).catch(() => {});
  };
  const content = payload.data?.object?.content;
  if (content?.type === "reaction") {
    await handleReaction(payload, "webhook");
  } else if (
    content?.type === "attachment" ||
    content?.type === "voice" ||
    content?.type === "group" ||
    (content?.type === "text" &&
      (targetsPrivateMedia(payload.data?.object?.parentMessageId) ||
        targetsIntake(content.text, payload.data?.object?.parentMessageId)))
  ) {
    const result = await receiveMedia(payload, seen);
    await receipt;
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
      if (source && readReceiptTarget(payload) === source) seen(source);
      const reply = await handleInboundText(text, "photon", {
        sentAt: payload.data?.object?.createdAt,
        photonId: source,
        parentMessageId: payload.data?.object?.parentMessageId,
      });
      await receipt;
      await sendPhoton(reply, replyKey, {
        replyTo: rich ? thread?.messageId : source,
      });
    }
  }
  return Response.json({ ok: true });
}
