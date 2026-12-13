import { Photon } from "@photon-ai/api";
import { config } from "../config";
import { read, update, id, now, type Message } from "../store";

export async function sendPhoton(
  text: string,
  key = id("msg"),
  links: Pick<Message, "notification" | "replyTo"> = {},
) {
  const senderId = process.env.PHOTON_SENDER_ID || read().photonSpace?.senderId;
  const spaceId = config.photon.spaceId || read().photonSpace?.spaceId;
  const mocked = config.photon.mock || !spaceId || !senderId;
  update((db) =>
    db.messages.push({
      id: key,
      channel: "photon",
      direction: "out",
      text,
      at: now(),
      mocked,
      ...links,
    }),
  );
  if (mocked || !senderId || !spaceId) return;
  const client = new Photon({
    headers: {
      Authorization: `Bearer ${config.photon.apiKey}`,
      "Photon-Version": "2026-07-01",
    },
  });
  try {
    const sent = await client.projects.sendMessage({
      path: { id: config.photon.projectId },
      headers: { idempotencyKey: key },
      body: {
        spaceId,
        senderId,
        content: { type: "text", format: "plain", text },
      },
    });
    // A provider ID confirms acceptance only. Check delivery separately.
    const providerId = sent?.id;
    if (typeof providerId === "string" && providerId)
      update((db) => {
        const msg = db.messages.find(
          (m) => m.direction === "out" && m.id === key,
        );
        if (msg) msg.providerId = providerId;
      });
  } catch {
    update((db) => {
      const msg = db.messages.find((m) => m.id === key);
      if (msg) msg.failed = true;
    });
    console.error("Photon delivery failed. Check the dashboard.");
  }
}

export type PhotonEvent = {
  type: string;
  data?: {
    projectId?: string;
    object?: {
      createdAt?: string;
      id?: string;
      space?: { id?: string; kind?: string; participantIds?: string[] };
      receivedBy?: { id?: string };
      content?: { type?: string; text?: string };
      sentBy?: { kind?: string; id?: string };
      platform?: string;
    };
  };
};

// A single synthetic family is pinned to its direct conversation. Never learn a new
// recipient from an arbitrary inbound event, even with a valid webhook signature.
export function recordPhotonInbound(evt: PhotonEvent) {
  const msg = evt.data?.object;
  const text = msg?.content?.text?.trim();
  if (
    evt.type !== "message.received" ||
    !text ||
    !msg?.id ||
    !msg.sentBy?.id ||
    msg.sentBy.kind !== "human" ||
    msg.content?.type !== "text" ||
    msg.platform !== "imessage" ||
    !msg.space?.id ||
    msg.space.kind !== "direct" ||
    (msg.space.participantIds?.length || 0) > 2 ||
    evt.data?.projectId !== config.photon.projectId ||
    !msg.receivedBy?.id ||
    (process.env.PHOTON_SENDER_ID &&
      msg.receivedBy.id !== process.env.PHOTON_SENDER_ID)
  )
    return;
  const key = msg.id;
  const spaceId = msg.space.id;
  const senderId = msg.receivedBy.id;
  return update((db) => {
    if (db.messages.some((m) => m.id === key)) return;
    const pinned = config.photon.spaceId || db.photonSpace?.spaceId;
    if (!pinned) {
      const code = process.env.PHOTON_PAIR_CODE;
      if (!code || !msg.sentBy?.id || text !== "pair " + code) return;
      db.photonSpace = { spaceId, senderId, personId: msg.sentBy.id };
      db.messages.push({
        id: key,
        channel: "photon",
        direction: "in",
        text: "Test phone paired",
        at: now(),
      });
      return "status";
    }
    if (
      /^pair(?:\s|$)/i.test(text) ||
      spaceId !== pinned ||
      (db.photonSpace?.senderId && db.photonSpace.senderId !== senderId) ||
      (db.photonSpace?.personId && db.photonSpace.personId !== msg.sentBy?.id)
    )
      return;
    db.photonSpace = { spaceId, senderId, personId: msg.sentBy?.id };
    db.messages.push({
      id: key,
      channel: "photon",
      direction: "in",
      photonOrigin:{personId:msg.sentBy!.id!,spaceId,senderId,projectId: config.photon.projectId, sentAt:msg.createdAt ?? ""},
      text,
      at: now(),
    });
    return text;
  });
}
