import { therapy } from "../accounts";
import { read, update, type Run } from "../store";
import { isCare } from "./types";

// Bright Steps sessions cannot outlive the browser's 25-minute limit.
const lifetimeMs = 25 * 60 * 1000;

function expired(run: Run, now: number) {
  return (
    run.userId === "me" &&
    !run.endedAt &&
    (therapy(run.choreId) || isCare(run.choreId)) &&
    Date.parse(run.startedAt) <= now - lifetimeMs
  );
}

function timeoutMessage(run: Run, used: boolean) {
  const ref = run.receipt?.ref ?? run.careReceipt?.ref;
  if (ref)
    return `The Bright Steps session timed out. The portal recorded reference ${ref}. Check the portal before trying again.`;
  if (used)
    return "The Bright Steps session timed out after your approval was used. I couldn’t verify the result. Check the portal before trying again.";
  return "The Bright Steps session timed out before submission. You can start a new request.";
}

export function recoverExpiredRuns(): number {
  // update() always replaces the file. Skip that work on ordinary messages.
  const now = Date.now();
  if (!read().runs.some((run) => expired(run, now))) return 0;

  return update((db) => {
    // A worker may have finished or recorded a receipt since the first read.
    const time = new Date();
    const at = time.toISOString();
    const stale = db.runs.filter((run) => expired(run, time.getTime()));
    for (const run of stale) {
      let used = false;
      for (const approval of db.approvals) {
        if (approval.runId !== run.id) continue;
        if (approval.used || approval.usedAt) {
          used = true;
        } else if (
          approval.status === "pending" ||
          approval.status === "approved"
        ) {
          approval.status = "expired";
          approval.decidedAt ??= at;
        }
      }
      delete run.ticket;
      run.cancelRequested = true;
      run.endedAt = at;
      // A crash during browser cleanup can leave a final result without endedAt.
      if (run.status === "succeeded" || run.status === "failed") continue;

      run.status = "failed";
      delete run.summary;
      run.error = timeoutMessage(run, used);
      run.steps.push({
        at,
        tool: "stopped",
        input: null,
        output: run.error,
        blocked: true,
      });
    }
    return stale.length;
  });
}
