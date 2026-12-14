import { config } from "../config";
import { pollTapbacks } from "./tapback-poll";
import { handleReaction } from "./reaction-handler";
import { reportProgress } from "../autonomy/jobs";
import { notifyPracticeSuccess } from "./practice-confirmation";

const key = Symbol.for("kuebiko.inboxChecks");
const host = globalThis as typeof globalThis & { [key]?: NodeJS.Timeout };

// Reaction delivery via webhook varies by project. Poll only while a
// question is pending. Both paths share the same atomic decision/claim.
export function startInboxChecks() {
  if (host[key]) return;
  // Recover only an unclaimed, still-current success if the server stopped
  // between storing the offline result and notifying the paired phone.
  if (!config.photon.mock) void notifyPracticeSuccess();
  function tick() {
    if (process.env.KUEBIKO_RICH_MESSAGES === "1" && !config.photon.mock)
      void pollTapbacks((event) => handleReaction(event, "poll")).catch(
        () => {},
      );
    if (process.env.KUEBIKO_WEB_TASKS === "1")
      void reportProgress().catch(() => {});
  }
  host[key] = setInterval(tick, 5000);
  host[key].unref();
}
