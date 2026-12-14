import { Photon } from "@photon-ai/api";
import { config } from "../config";
import { claimPracticeConfirmation } from "./field-rehearsal";

export const practiceConfirmation =
  "Simulation only. The corrected copy was resubmitted successfully exactly once. SMS stayed unchecked. Nothing was sent to the clinic.";

// No caller can supply a recipient, message body, action, or success flag.
// A server starting without the webhook's transient token can only check
// the earlier, catch-up-enabled result.
export async function notifyPracticeSuccess(token?: symbol): Promise<void> {
  try {
    const ticket = claimPracticeConfirmation(token);
    if (!ticket) return;
    const { senderId, spaceId, questionHash } = ticket;
    const { projectId, apiKey } = config.photon;
    const client = new Photon({
      retry: false,
      telemetry: false,
      headers: {
        Authorization: "Bearer " + apiKey,
        "Photon-Version": "2026-07-01",
      },
    });
    const message = await client.projects.sendMessage(
      {
        path: { id: projectId },
        headers: { idempotencyKey: "practice-confirmation-" + questionHash },
        body: {
          spaceId,
          senderId,
          content: { type: "text", format: "plain", text: practiceConfirmation },
        },
      },
      { signal: AbortSignal.timeout(6000) },
    );
    if (
      message.platform === "imessage" &&
      message.projectId === projectId &&
      message.space.platform === "imessage" &&
      message.space.kind === "direct" &&
      message.space.id === spaceId &&
      message.sentBy.platform === "imessage" &&
      message.sentBy.id === senderId &&
      !message.parentMessageId &&
      !message.deletedAt &&
      message.content.type === "text" &&
      message.content.text === practiceConfirmation &&
      message.status !== "failed" &&
      message.status !== "received"
    )
      ticket.save(message.id);
  } catch {
    // Private or stale evidence, lost claim race, or unconfirmed transport.
    // Never replay a simulation or retry an ambiguous send.
  }
}
