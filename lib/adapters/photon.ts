import { Photon } from "@photon-ai/api";
import { config } from "../config";
import { read, update, id, now } from "../store";

export async function sendPhoton(text: string, key = id("msg")) {
  const senderId = process.env.PHOTON_SENDER_ID || read().photonSpace?.senderId;
  const spaceId = config.photon.spaceId;
  const mocked = config.photon.mock || !spaceId || !senderId;
  update(db => db.messages.push({id:key, channel:"photon", direction:"out", text, at:now(), mocked}));
  if (mocked || !senderId) return;
  const client = new Photon({ headers: {
    Authorization: `Bearer ${config.photon.apiKey}`, "Photon-Version": "2026-07-01"
  }});
  try {
    await client.projects.sendMessage({
      path:{ id:config.photon.projectId }, headers:{idempotencyKey:key},
      body:{spaceId, senderId, content:{type:"text",format:"plain",text}}
    });
  } catch {
    update(db => { const msg = db.messages.find(m => m.id === key); if (msg) msg.failed = true; });
    console.error("Photon delivery failed. Check the dashboard.");
  }
}

export type PhotonEvent = {
  type: string;
  data?: { projectId?: string; object?: { id?: string; space?: { id?: string }; receivedBy?: { id?: string };
    content?: { type?:string; text?: string }; sentBy?: { kind?: string; id?:string }; platform?:string } };
};

// A single synthetic family is pinned to its direct conversation. Never learn a new
// recipient from an arbitrary inbound event, even with a valid webhook signature.
export function recordPhotonInbound(evt: PhotonEvent) {
  const msg = evt.data?.object;
  const text = msg?.content?.text?.trim();
  if (evt.type !== "message.received" || !text || !msg?.id || msg.sentBy?.kind !== "human" ||
      msg.content?.type !== "text" || msg.platform !== "imessage" ||
      !config.photon.spaceId || msg.space?.id !== config.photon.spaceId ||
      evt.data?.projectId !== config.photon.projectId || !msg.receivedBy?.id ||
      (process.env.PHOTON_SENDER_ID && msg.receivedBy.id !== process.env.PHOTON_SENDER_ID)) return;
  const key = msg.id;
  return update(db => {
    if (db.messages.some(m => m.id === key)) return;
    db.photonSpace = {spaceId:config.photon.spaceId,senderId:msg.receivedBy?.id};
    db.messages.push({id:key,channel:"photon",direction:"in",text,at:now()});
    return text;
  });
}
