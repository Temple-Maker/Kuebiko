// Start a run in the background (web + Photon) and hand back its id as soon as the browser is up.
import { runChore } from "./agent/run";
import type { Run } from "./store";

export function startRunInBackground(choreId: string, userId = "me"): Promise<Run> {
  return new Promise((resolve, reject) => {
    runChore(choreId, { userId, onStart: resolve }).catch(reject);
  });
}
