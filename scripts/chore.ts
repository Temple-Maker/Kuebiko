// Run a chore from the terminal (this is what runs inside the smol machine).
//   npm run chore -- pay-electric-bill
// Approvals: answer here, in the web UI, or by replying to the Photon message.
import readline from "node:readline/promises";
import { runChore } from "@/lib/agent/run";
import { chores } from "@/lib/agent/chores";
import { read } from "@/lib/store";
import { decide } from "@/lib/trust/approvals";

const choreId = process.argv[2];
if (!choreId) {
  console.log(
    "Usage: npm run chore -- <chore-id>\n" +
      chores
        .map((c) => `  ${c.id}${c.template ? "  (template)" : ""}  ${c.title}`)
        .join("\n"),
  );
  process.exit(1);
}

let runId: string | undefined;
const asked = new Set<string>();
const timer = process.stdin.isTTY
  ? setInterval(async () => {
      const a = read().approvals.find(
        (x) => x.runId === runId && x.status === "pending" && !asked.has(x.id),
      );
      if (!a) return;
      asked.add(a.id);
      const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout,
      });
      const ans = await rl.question(
        `\nApprove ${a.action}: $${a.amountUsd.toFixed(2)} to ${a.payee}? [y/N] `,
      );
      rl.close();
      decide(a.id, /^y(es)?$/i.test(ans.trim()), "terminal");
    }, 500)
  : undefined;

const run = await runChore(choreId, {
  onStart: (r) => {
    runId = r.id;
    console.log(
      `run ${r.id} · ${r.mode || "notte"} session ${r.sessionId}\nwatch it live in the web app (npm run dev)`,
    );
  },
});
if (timer) clearInterval(timer);
console.log(
  JSON.stringify(
    {
      id: run.id,
      status: run.status,
      summary: run.summary,
      error: run.error,
      steps: run.steps.length,
      traceId: run.traceId,
    },
    null,
    2,
  ),
);
process.exit(run.status === "succeeded" ? 0 : 1);
