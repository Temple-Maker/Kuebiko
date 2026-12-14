import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config";
import type { Mail } from "../family/record";

export type Destination = { mode: "local" | "primitive"; address: string };
export type Draft = Destination & {
  id: string;
  channel: string;
  sourceRunId?: string;
  createdAt: number;
  body: string;
  subject: string;
};
export type Outcome =
  "sending" | "local" | "accepted" | "delivered" | "failed" | "unknown";
type Mailbox = {
  // Managed fixtures use a stable synthetic ID in the family ledger. Keep
  // the authenticated envelope ID private to the host's mailbox.
  inbox: (Mail & Destination & { providerEmailId?: string })[];
  draft?: Draft;
  last?: Destination & {
    id: string;
    status: Outcome;
    sourceRunId?: string;
    digest?: string;
    approvalDigest?: string;
    received?: boolean;
  };
};

const filename = () => path.join(config.dataDir, "mailbox.json");

export function mailbox(): Mailbox {
  try {
    return JSON.parse(fs.readFileSync(filename(), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return { inbox: [] };
  }
}

// Lock only synchronous changes, never a network call. Close on lock timeout or
// corrupt storage rather than inventing fresh state that could repeat a send.
export function changeMailbox<T>(change: (box: Mailbox) => T): T {
  const file = filename();
  const lock = file + ".lock";
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const until = performance.now() + 2000;
  while (true) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        performance.now() >= until
      )
        throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  const tmp = file + "." + crypto.randomUUID();
  try {
    const box = mailbox();
    const result = change(box);
    fs.writeFileSync(tmp, JSON.stringify(box), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
    return result;
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmdirSync(lock);
  }
}

export function sameInbox(a: Destination, b: Destination) {
  return a.mode === b.mode && a.address === b.address;
}
