import { initTracing, observe } from "../tracing";
import type { Destination, Outcome } from "./state";

// Never pass the operation itself to observe. Its arguments and return value
// could contain a draft, an email address or the entire reply.
export async function mailEvent(
  action: "receive" | "list" | "read" | "draft" | "cancel" | "send" | "status",
  mode: Destination["mode"],
  outcome: Outcome | "ok" | "ignored" | "blocked" | "duplicate" | "missing",
  sessionId?: string,
) {
  try {
    initTracing();
    await observe(
      {
        name: "mailbox." + action,
        type: "tool",
        ...(sessionId ? { sessionId } : {}),
      },
      () => ({
        mode,
        outcome,
      }),
    );
  } catch {
    // A telemetry outage must not change a delivery result or cause a retry.
  }
}
