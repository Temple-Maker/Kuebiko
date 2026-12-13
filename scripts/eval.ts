// Run a chore N times and watch it get better. Each run's lessons feed the next one.
//   npm run eval -- pay-electric-bill 3
// Approvals are auto-granted ONLY here, and only within your spend limits, so the eval can run unattended.
// Prints one row per run: outcome, steps, seconds, how many lessons it started with, blocked clicks, trace id.
import { runChore } from "@/lib/agent/run";
import { lessonsFor } from "@/lib/agent/learn";
import { read } from "@/lib/store";
import { decide } from "@/lib/trust/approvals";

const choreId = process.argv[2] ?? "pay-electric-bill";
const n = Number(process.argv[3] ?? 3);
const approver = setInterval(() => {
  for (const a of read().approvals.filter((x) => x.status === "pending")) decide(a.id, true, "eval");
}, 500);

const header = "run\tstatus\tsteps\tsec\tlessons\tblocked\ttrace";
const rows: string[] = [];
console.log(header);
for (let i = 1; i <= n; i++) {
  const lessons = lessonsFor(choreId).length;
  const t0 = Date.now();
  const run = await runChore(choreId);
  const blocked = run.steps.filter((s) => s.blocked).length;
  rows.push([i, run.status, run.steps.length, Math.round((Date.now() - t0) / 1000), lessons, blocked, run.traceId ?? "-"].join("\t"));
  console.log(rows.at(-1));
}
clearInterval(approver);
console.log(`\n${header}\n${rows.join("\n")}`);
console.log(`\nsuccess ${rows.filter((r) => r.includes("succeeded")).length}/${n}`);
process.exit(0);
