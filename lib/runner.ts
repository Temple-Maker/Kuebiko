import { checkSource } from "./mailbox/source";
import { isCare, type CareRequest } from "./care/types";
import { spawn } from "node:child_process";
import { runChore } from "./agent/run";
import { reserve, mode } from "./agent/billing";
import { therapy } from "./accounts";
import { now, update, type Run } from "./store";
import { notify } from "./adapters/notify";

export async function startRunInBackground(
  choreId: string,
  userId = "me",
  request?: string,
  care?: CareRequest,
  photonRequestIds?: string[],
): Promise<Run> {
  if (!therapy(choreId) && !isCare(choreId)) {
    if (choreId !== "pay-electric-bill") throw Error("Unknown chore");
    return new Promise((resolve, reject) => {
      runChore(choreId, { userId, onStart: resolve }).catch(reject);
    });
  }
  const run = reserve(choreId, { userId, request, care, photonRequestIds });
  const source = userId === "me" ? await checkSource(choreId, run.id) : undefined;
  if (source) {
    update((db) => {
      const current = db.runs.find((r) => r.id === run.id)!;
      current.primitiveSource = source;
    });
    run.primitiveSource = source;
  }
  const isolated =
    process.env.USE_SMOL === "1" ||
    (mode() === "notte" && process.env.USE_SMOL !== "0");
  const cmd = isolated ? "./smol/run.sh" : process.execPath;
  const args = isolated
    ? [choreId]
    : ["--import", "tsx", "scripts/chore.ts", choreId];
  const proc = spawn(cmd, args, {
    stdio: "ignore",
    env: { ...process.env, KUEBIKO_RUN_ID: run.id },
  });
  function fail() {
    let message =
      "The browser worker stopped. Check the portal before trying again.";
    const changed = update((db) => {
      const item = db.runs.find((r) => r.id === run.id);
      if (item && !item.endedAt) {
        if (item.receipt || item.careReceipt)
          message =
            "The portal recorded " +
            (item.receipt || item.careReceipt)!.ref +
            ". Please check it before trying again.";
        for (const a of db.approvals)
          if (a.runId === item.id && !a.used) a.status = "expired";
        Object.assign(item, {
          status: "failed",
          endedAt: now(),
          error: message,
          ticket: undefined,
        });
        return true;
      }
    });
    if (changed) void notify(message);
  }
  proc.once("error", fail);
  proc.once("exit", (code) => {
    if (code !== 0) fail();
  });
  return run;
}
