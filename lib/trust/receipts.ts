import { pay } from "../accounts";
import { update, type DB } from "../store";

export function previous(db: DB, userId: string, chore: string) {
  const invoice = chore === pay ? "BS-104" : "BS-105";
  return db.runs.find(
    (r) =>
      r.userId === userId &&
      r.receipt?.invoice === invoice &&
      (r.scenario ?? 0) === (db.scenarios[userId] ?? 0),
  )?.receipt;
}
export function newScenario(userId = "me") {
  return update((db) => {
    if (db.runs.some((r) => r.userId === userId && !r.endedAt))
      return "Finish the current chore before starting a new demo.";
    delete db.careDialog;
    db.scenarios[userId] = (db.scenarios[userId] ?? 0) + 1;
    return "The demo has a fresh statement. I kept your history, lessons and daily spending total.";
  });
}
