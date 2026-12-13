import { assess } from "../agent/feedback";
import { booking } from "../care/types";
import { read } from "../store";

// Recreate the message at confirmation time. A new appointment, scenario or
// changed receipt invalidates a preview instead of silently changing its text.
export function latestBooking() {
  const db = read();
  if (db.careDialog?.stage === "slot" || db.careDialog?.stage === "task")
    return;
  const run = db.runs.findLast(
    (r) =>
      r.userId === "me" &&
      r.choreId === booking &&
      (r.scenario ?? 0) === (db.scenarios.me ?? 0),
  );
  if (!run?.endedAt || !run.careReceipt?.slot || run.cancelRequested) return;
  const approvals = db.approvals.filter((a) => a.runId === run.id);
  const { ref, slot, at } = run.careReceipt;
  if (
    !assess(run, approvals).outcomeVerified ||
    !(
      Date.parse(approvals[0].usedAt!) <= Date.parse(at) &&
      Date.parse(at) <= Date.parse(run.endedAt)
    ) ||
    !/^APT-[A-F0-9]{10}$/.test(ref) ||
    !/^(Mon|Tue|Wed|Thu|Fri), [A-Z][a-z]{2} \d{1,2} at (9:30 AM|2:30 PM) Pacific$/.test(
      slot.label,
    )
  )
    return;
  return {
    run,
    body: `Bright Steps test appointment confirmed for ${slot.label}. Reference ${ref}. No fee.`,
  };
}
