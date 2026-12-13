import { handleProviderDirectory } from "./provider-directory";
import { handleLocationText, locationContext } from "./location";
import { handleProfileText } from "./profile";
import { handleNudgeText } from "./proactive";
import { handleCallbackUpdate } from "./followups";
import { handleTaskText } from "./tasks";
import { handleMachineText } from "./machine";
import { handleContactText } from "./contacts";
import { handleCalendarText } from "./calendar";
import { handleDirectMail } from "../autonomy/mail";
import { reviewRecentEmail } from "../autonomy/draft-review";
import { handleResearchText } from "./research";
import { handleAvailabilityText } from "./availability";
import { handleReservationText } from "./reservation";
import { confirmedSummary, handleConfirmedText } from "./confirmed";
import { handleInboxText } from "./incoming";
import { controlWeb, handleOfferText } from "../autonomy/jobs";
import { type Context } from "../autonomy/state";
import { read } from "../store";
import { scheduled } from "../care/dialog";

export async function personal(text: string, ctx: Context) {
  if (!["photon", "web"].includes(ctx.by)) return;
  const offered = handleOfferText(text, ctx);
  if (offered !== undefined) return offered;
  const draft = reviewRecentEmail(text, ctx);
  if (draft !== undefined) return draft;
  const callback = handleCallbackUpdate(text, ctx);
  if (callback !== undefined) return callback;
  const place = handleLocationText(text, ctx);
  if (place !== undefined) return place;
  const provider = await handleProviderDirectory(text, ctx);
  if (provider !== undefined) return provider;
  const profile = handleProfileText(text, ctx) ?? handleNudgeText(text, ctx);
  if (profile !== undefined) return profile;
  const task = await handleTaskText(text, ctx);
  if (task !== undefined) return task;
  if (/^personal tools[?.!]?$/i.test(text))
    return "Ask me to plan an outing, research a public question, keep a list, remind you by iMessage, check availability, work on a public form, or email someone. I’ll tell you if I need an answer or sign-in. I can’t make purchases.";
  const confirmed = handleConfirmedText(text);
  if (confirmed !== undefined) return confirmed;
  if (/^my appointments[.?!]?$/i.test(text)) {
    const bookings = confirmedSummary();
    if (bookings) {
      const tests = scheduled(read());
      return (
        bookings +
        (tests.length
          ? "\n\nBright Steps test appointments\n" + tests.join("\n")
          : "")
      );
    }
  }
  const ack = handleInboxText(text, ctx);
  if (ack !== undefined) return ack;
  for (const action of [
    () => handleDirectMail(text, ctx),
    () => handleContactText(text, ctx),
    () => handleReservationText(text, ctx),
    () => handleCalendarText(text),
    () => handleMachineText(text),
    () =>
      process.env.KUEBIKO_AUTONOMY === "1" && locationContext(text, ctx)
        ? undefined
        : handleResearchText(text),
    () => handleAvailabilityText(text, ctx),
  ]) {
    const value = await action();
    if (value !== undefined) return value;
  }
  if (process.env.KUEBIKO_AUTONOMY === "1") return controlWeb(text, ctx);
}

export function useConversation(text: string) {
  if (process.env.KUEBIKO_AUTONOMY !== "1" || !process.env.OPENAI_API_KEY)
    return false;
  const db = read();
  if (db.careDialog || db.runs.some((r) => !r.endedAt)) return false;
  if (
    /^(?:help|status|start new demo|yes|ok|no|approve|deny|stop|cancel|never mind|y|n|what did you do|what happened|how did you improve|helpful|unhelpful|my forms|my appointments|what do i owe|appointment status|see steps|group safe fills|more detail|shorter updates|read fields one by one|run cost)[!?.]*$/i.test(
      text,
    )
  )
    return false;
  if (
    /^(?:feedback\b|email my (?:booking|appointment|visit|receipt|confirmation)|email status|mail status|send email$|cancel email|discard email|(?:draft|write|compose) (?:an? )?(?:e-?mail|mail)(?::| (?:to (?:the |my )?test inbox|saying|that says|with the text)\b)|(?:read|open|show|list|check|what.s in) (?:my |the )?(?:latest )?(?:inbox|emails?|mail)\b)/i.test(
      text,
    )
  )
    return false;
  if (
    /\b(?:bright steps|maya|copay|speech therapy|IEP|BS-10[45]|duplicate charge)\b/i.test(
      text,
    ) &&
    !/https?:\/\//i.test(text)
  )
    return false;
  return true;
}
