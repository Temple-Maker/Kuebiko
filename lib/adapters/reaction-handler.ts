import { handleReservationLike } from "../personal/reservation";
import { sendPhoton } from "./photon";
import { acceptTapback } from "./tapback";
import { handleMailLike } from "../mailbox";
import { handleContactLike } from "../personal/contacts";
import { startApprovedCallback } from "../autonomy/jobs";

export async function handleReaction(
  event: unknown,
  source?: "webhook" | "poll",
) {
  if (process.env.KUEBIKO_RICH_MESSAGES !== "1") return;
  const approved = acceptTapback(event, source);
  if (approved) {
    if (approved.mail) {
      const { contact, parent, photonId, sentAt } = approved.mail;
      const reply = await (contact ? handleContactLike : handleMailLike)(
        parent,
        { by: "photon", sentAt, photonId, parentMessageId: parent },
      );
      if (reply)
        await sendPhoton(reply, approved.key, { privateKind: "reaction" });
      return;
    }
    if (approved.reservation) {
      const { parent, photonId, sentAt } = approved.reservation;
      const result = await handleReservationLike(parent, {
        by: "photon",
        sentAt,
        photonId,
        parentMessageId: parent,
      });
      if (result)
        await sendPhoton(result, approved.key, { privateKind: "reaction" });
      return;
    }
    const reply = approved.consent
      ? startApprovedCallback(approved.consent)
      : approved.text;
    if (reply)
      await sendPhoton(reply, approved.key, { privateKind: "reaction" });
    return;
  }
  // Let a casual reaction stand on its own. No extra acknowledgment.
}
