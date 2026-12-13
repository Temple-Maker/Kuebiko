// Photon: talk to your agent over iMessage / WhatsApp / Telegram / SMS.
// THIN ADAPTER, written from https://photon.codes docs (API version 2026-07-01). Not run against a live key.
// Without PHOTON_API_KEY (or with PHOTON_MOCK=1) messages are only logged and stored, so the demo still works.
import crypto from "node:crypto";
import { config } from "../config";
import { read, update, id, now } from "../store";

const API = "https://api.photon.codes/v1";

export async function sendPhoton(text: string): Promise<void> {
  const space = read().photonSpace ?? (config.photon.spaceId ? { spaceId: config.photon.spaceId } : undefined);
  const mocked = config.photon.mock || !space;
  update((db) => void db.messages.push({ id: id("msg"), channel: "photon", direction: "out", text, at: now(), mocked }));
  if (mocked) {
    console.log(`[photon:mock] ${text.slice(0, 120)}`);
    return;
  }
  const res = await fetch(`${API}/projects/${config.photon.projectId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.photon.apiKey}`,
      "Photon-Version": "2026-07-01",
      "Content-Type": "application/json",
      "idempotency-key": crypto.randomUUID(),
    },
    body: JSON.stringify({
      spaceId: space!.spaceId,
      ...(space!.senderId ? { senderId: space!.senderId } : {}),
      content: { type: "text", format: "plain", text },
    }),
  });
  if (!res.ok) console.error(`[photon] send failed: HTTP ${res.status} ${await res.text()}`);
}

/** Shape of the `message.received` webhook event we rely on (only the fields we read). */
export type PhotonEvent = {
  type: string;
  data?: { object?: { id?: string; space?: { id?: string }; receivedBy?: { id?: string }; content?: { text?: string }; sender?: { id?: string } } };
};

/** Pull the text out of an inbound event and remember the conversation so updates go back to it. */
export function recordPhotonInbound(evt: PhotonEvent): string | undefined {
  const msg = evt.data?.object;
  const text = msg?.content?.text;
  if (evt.type !== "message.received" || !text) return undefined;
  update((db) => {
    if (msg?.space?.id) db.photonSpace = { spaceId: msg.space.id, senderId: msg.receivedBy?.id };
    db.messages.push({ id: id("msg"), channel: "photon", direction: "in", text, from: msg?.sender?.id, at: now() });
  });
  return text;
}
