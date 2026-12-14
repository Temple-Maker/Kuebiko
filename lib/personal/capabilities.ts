import { read } from "../store";
import { canScheduleFromWeb } from "./tasks";

export function webRemindersEnabled() {
  return canScheduleFromWeb(read());
}

export function assistantHelp(by: string) {
  const web = by === "web";
  return [
    "I can help with writing, planning, public research, tasks and appointment openings.",
    process.env.KUEBIKO_ARTIFACTS === "1" &&
      "I can turn notes into a one-page PDF.",
    web && !webRemindersEnabled()
      ? "You can view and cancel reminders here. Set new ones on your paired phone."
      : "I can schedule one-time or repeating reminders for delivery by iMessage.",
    web
      ? "Use your paired phone to review and send personal email or reserve a free Cal.com appointment."
      : "I’ll show you a review before sending personal email or booking a free appointment.",
    "I can help with supported public forms. Purchases are off. Bright Steps and the test inbox use sample data.",
  ]
    .filter(Boolean)
    .join(" ");
}
