import { locationLogText } from "../personal/location";
import { Photon } from "@photon-ai/api";
import { config } from "../config";
import { read, update, id, now, type Message } from "../store";

import { threadedTextBody } from "./photon-rich";
import { photonParts } from "./photon-links";

export async function sendPhoton(
  text: string,
  key = id("msg"),
  links: Pick<
    Message,
    "notification" | "replyTo" | "privateKind" | "phoneOffer" | "callbackOffer"
  > = {},
) {
  const phone = read().photonSpace;
  const senderId = process.env.PHOTON_SENDER_ID || phone?.senderId;
  const spaceId = config.photon.spaceId || phone?.spaceId;
  const mocked = config.photon.mock || !spaceId || !senderId;
  const rich = process.env.KUEBIKO_RICH_MESSAGES === "1";
  const parts =
    rich && !links.privateKind && !links.notification
      ? photonParts(text, key, config.appUrl)
      : [{ text, key }];
  const client = mocked
    ? undefined
    : new Photon({
        retry: false,
        telemetry: false,
        headers: {
          Authorization: "Bearer " + config.photon.apiKey,
          "Photon-Version": "2026-07-01",
        },
      });
  for (const part of parts) {
    const first = part.key === key;
    // Claim every part before contacting Photon. A timeout must not replay
    // the already-sent answer, or leak a second copy of a private summary.
    const claimed = update((db) => {
      if (db.messages.some((m) => m.id === part.key)) return false;
      db.messages.push({
        id: part.key,
        channel: "photon",
        direction: "out",
        at: now(),
        mocked,
        text:
          links.privateKind === "media"
            ? "[Private attachment reply]"
            : part.text,
        ...(first ? links : {}),
      });
      return true;
    });
    if (!claimed) return;
    if (!client || !spaceId || !senderId) continue;
    try {
      const body = rich
        ? threadedTextBody(spaceId, senderId, part.text, links.replyTo)
        : {
            spaceId,
            senderId,
            content: {
              type: "text" as const,
              format: "plain" as const,
              text: part.text,
            },
          };
      if (!body) throw Error("No pinned recipient");
      const sent = await client.projects.sendMessage({
        path: { id: config.photon.projectId },
        headers: { idempotencyKey: part.key },
        body,
      });
      const providerId = sent?.id;
      if (
        typeof providerId !== "string" ||
        !providerId ||
        sent.status === "failed"
      )
        throw Error("No provider acceptance");
      update((db) => {
        const row = db.messages.find(
          (m) => m.direction === "out" && m.id === part.key,
        );
        if (row) row.providerId = providerId;
      });
    } catch {
      update((db) => {
        const row = db.messages.find(
          (m) => m.direction === "out" && m.id === part.key,
        );
        if (row) row.failed = true;
      });
      console.error("Photon delivery unconfirmed. Check the dashboard.");
      return;
    }
  }
}

export type PhotonEvent = {
  type: string;
  data?: {
    projectId?: string;
    object?: {
      parentMessageId?: string;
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
  const text =
    typeof msg?.content?.text === "string" ? msg.content.text.trim() : "";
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
    const logged = locationLogText(text, key);
    db.messages.push({
      id: key,
      channel: "photon",
      direction: "in",
      photonOrigin: {
        personId: msg.sentBy!.id!,
        spaceId,
        senderId,
        projectId: config.photon.projectId,
        sentAt: msg.createdAt ?? "",
      },
      text: logged,
      ...(logged !== text ? { privateKind: "location" as const } : {}),
      at: now(),
    });
    return text;
  });
}
