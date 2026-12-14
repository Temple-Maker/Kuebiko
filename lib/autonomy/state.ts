import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { config } from "../config";
export type Context = {
  by: string;
  /** Set by the web route after checking the app cookie, never by a client. */
  webReminderId?: string;
  webMailId?: string;
  webReviewId?: string;
  sentAt?: string;
  photonId?: string;
  parentMessageId?: string;
};
export type Intent = "fill" | "submit" | "book" | "read";
export type Job = {
  id: string;
  by: string;
  started: number;
  goal: string;
  url?: string;
  search?: string;
  useContact?: boolean;
  consent?: import("./consent").CallbackOffer;
  intent: Intent;
};
export type Progress = {
  status: "running" | "needs_input" | "succeeded" | "failed" | "uncertain";
  detail: string;
  host?: string;
  viewerUrl?: string;
  events: number;
  at: number;
  question?: string;
  review?: "fill" | "submit" | "book";
  callbackOffer?: import("./consent").CallbackOffer;
  phoneOffer?: { number: string; host: string };
  diagnosis?: import("./browser").WebPage["validation"];
};
export const root = () => path.resolve(config.dataDir, "web-tasks");
export function save(dir: string, name: string, value: unknown) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, name);
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  fs.renameSync(tmp, file);
}
export function get<T>(dir: string, name: string): T | undefined {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
}
export function current() {
  const meta = get<Pick<Job, "id" | "by" | "started">>(root(), "current.json");
  if (!meta || !/^web_[a-f0-9]{12}$/.test(meta.id)) return;
  const dir = path.join(root(), meta.id);
  const status = get<Progress>(dir, "status.json");
  if (!status) return;
  return { dir, meta, status };
}
export const active = (s: Progress) =>
  s.status === "running" || s.status === "needs_input";
export function webState() {
  const job = current();
  if (!job) return;
  const { status, detail, host, events, viewerUrl } = job.status;
  return {
    status,
    detail,
    host,
    events,
    ...(job.status.review && status === "needs_input"
      ? {
          review: job.status.review,
          reviewId: job.meta.by === "web" ? job.status.question : undefined,
        }
      : {}),
    viewerUrl: active(job.status) ? viewerUrl : undefined,
  };
}
