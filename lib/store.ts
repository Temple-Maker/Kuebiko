import type { CareRequest, CareReceipt, CareDialog } from "./care/types";
import type { Family } from "./family/record";
// Tiny JSON-file store. Good enough for a hackathon; swap for Postgres/SQLite when you need to.
// The web app and the CLI share it, so approvals clicked in the browser unblock a CLI run.
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { config } from "./config";

export type User = {
  id: string;
  name: string;
  profileId?: string;
  billingVault?: { origin: string; id: string };
};
export type Site = {
  id: string;
  userId: string;
  name: string;
  loginUrl: string;
  connectedAt?: string;
};
export type Step = {
  at: string;
  tool: string;
  input: unknown;
  output: unknown;
  blocked?: boolean;
};
export type Run = {
  id: string;
  userId: string;
  choreId: string;
  status: "running" | "waiting_approval" | "succeeded" | "failed";
  modelUsed?: boolean;
  inputTokens?: number;
  outputTokens?: number;
  modelUsd?: number;
  mode?: "notte" | "chrome";
  care?: CareRequest;
  // Private delivery evidence. Never include in model prompts, Activity or reports.
  photonRequestIds?: string[];
  worker?: "smol" | "host";
  primitiveSource?: "verified" | "unavailable" | "mismatch";
  careReceipt?: CareReceipt;
  cancelRequested?: boolean;
  trap?: string;
  ticket?: string;
  scenario?: number;
  viewKey?: string;
  receipt?: {
    ref: string;
    invoice: string;
    amount: number;
    autopay: boolean;
    at: string;
  };
  sessionId?: string;
  viewerUrl?: string;
  traceId?: string;
  steps: Step[];
  summary?: string;
  error?: string;
  startedAt: string;
  endedAt?: string;
};
export type Approval = {
  id: string;
  runId: string;
  action: string;
  payee: string;
  amountUsd: number;
  reason: string;
  status: "pending" | "approved" | "denied" | "expired";
  decidedBy?: string;
  photonReplyId?: string;
  allowLike?: boolean;
  createdAt: string;
  careHash?: string;
  decidedAt?: string;
  expiresAt: string;
  usedAt?: string;
  used?: boolean;
};
export type Lesson = {
  choreId: string;
  text: string;
  fromRunId: string;
  at: string;
};
/** Every message in or out of Photon / Primitive (or their mocks), so the UI can show the conversation. */
export type Message = {
  id: string;
  channel: "photon" | "email" | "console";
  direction: "in" | "out";
  text: string;
  from?: string;
  at: string;
  mocked?: boolean;
  providerId?: string;
  researchLinks?: string[];
  callbackOffer?: import("./autonomy/consent").CallbackOffer;
  phoneOffer?: {host:string;number:string;answeredAt?:string};
  reactionTo?: string;
  reactionSource?: "webhook" | "poll";
  privateKind?: "media" | "location" | "reaction" | "artifact";
  photonOrigin?: { personId:string; spaceId:string; senderId:string; projectId:string; sentAt:string };
  replyTo?: string;
  notification?: { runId: string; purpose: "approval" | "result" };
  failed?: boolean;
};
export type DB = {
  careDialog?: CareDialog;
  scenarios: Record<string, number>;
  families: Record<string, Family>;
  deliveries: string[];
  users: User[];
  sites: Site[];
  runs: Run[];
  approvals: Approval[];
  lessons: Lesson[];
  messages: Message[];
  /** Where to send Photon updates. Captured from the first inbound message. */
  photonSpace?: { spaceId: string; senderId?: string; personId?: string };
};

const empty = (): DB => ({
  scenarios: {},
  families: {},
  deliveries: [],
  users: [],
  sites: [],
  runs: [],
  approvals: [],
  lessons: [],
  messages: [],
});
const file = () => path.resolve(config.dataDir, "db.json");

export function read(): DB {
  try {
    return { ...empty(), ...JSON.parse(fs.readFileSync(file(), "utf8")) };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return empty();
  }
}

/** Read-modify-write. Atomic rename so a crash never leaves half a file. */
export function update<T>(fn: (db: DB) => T): T {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  // mkdir is atomic across the host and the guest. Never reset a corrupt ledger.
  const lock = file() + ".lock";
  const until = Date.now() + 5000;
  while (true) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (error) {
      if (
        (error as NodeJS.ErrnoException).code !== "EEXIST" ||
        Date.now() > until
      )
        throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    const db = read();
    const out = fn(db);
    const tmp = file() + "." + crypto.randomUUID() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
    fs.renameSync(tmp, file());
    return out;
  } finally {
    fs.rmdirSync(lock);
  }
}

export const id = (prefix: string) =>
  `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
// The host owns the shared directory. A fresh file there is stamped by the
// same clock as the webhook and clinic, even when the VM boots a fraction of
// a second ahead or behind. Do not widen the approval validity window.
export function ledgerTime() {
  if (process.env.KUEBIKO_SHARED_CLOCK !== "1") return Date.now();
  const marker = path.join(config.dataDir, ".time-" + crypto.randomUUID());
  fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 });
  try {
    const ms = Math.floor(fs.statSync(marker).mtimeMs);
    if (!Number.isSafeInteger(ms) || Math.abs(ms - Date.now()) > 5000)
      throw Error("I couldn't confirm the approval clock.");
    return ms;
  } finally {
    fs.unlinkSync(marker);
  }
}
export const now = () => new Date(ledgerTime()).toISOString();

export function getOrCreateUser(userId = "me"): User {
  return update((db) => {
    let u = db.users.find((x) => x.id === userId);
    if (!u) db.users.push((u = { id: userId, name: userId }));
    return u;
  });
}
