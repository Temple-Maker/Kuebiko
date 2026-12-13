import { Photon } from "@photon-ai/api";
import { config } from "../config";
import { pairing } from "../personal/tasks";
import { read } from "../store";

// No free-form text, recipient, approval or action can be supplied by the
// caller. The isolated rehearsal owns a single claim before this is called.
export const practiceQuestion =
  "Simulation only. The phone error cleared on the copy. Should I resubmit the form? This is a practice question. Nothing will be sent to the clinic.";

export async function sendPracticeQuestion(owner: string, hash: string) {
  const db = read();
  const pin = db.photonSpace;
  const p = config.photon;
  if (
    !pin?.senderId ||
    !owner ||
    pairing(db) !== owner ||
    !/^[a-f0-9]{64}$/.test(hash) ||
    !p.apiKey ||
    p.mock ||
    process.env.FAMILY_OFFLINE === "1"
  )
    return;
  const client = new Photon({
    retry: false,
    telemetry: false,
    headers: {
      Authorization: "Bearer " + p.apiKey,
      "Photon-Version": "2026-07-01",
    },
  });
  const message = await client.projects.sendMessage(
    {
      path: { id: p.projectId },
      headers: { idempotencyKey: "rehearsal-" + hash },
      body: {
        spaceId: pin.spaceId,
        senderId: pin.senderId,
        content: { type: "text", format: "plain", text: practiceQuestion },
      },
    },
    { signal: AbortSignal.timeout(6_000) },
  );
  if (
    message.platform === "imessage" &&
    message.projectId === p.projectId &&
    message.space.platform === "imessage" &&
    message.sentBy.platform === "imessage" &&
    message.space.kind === "direct" &&
    message.space.id === pin.spaceId &&
    message.sentBy.id === pin.senderId &&
    !message.parentMessageId &&
    message.content.type === "text" &&
    message.content.text === practiceQuestion &&
    message.status !== "failed" &&
    /^[a-zA-Z0-9_-]{1,180}$/.test(message.id)
  )
    return message.id;
}
