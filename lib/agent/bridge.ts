// The local browser stays on the Mac, like a cloud browser. The guest may
// only inspect it or use observed references. No shell, URL, JS or text channel.
import fs from "node:fs";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { config } from "../config";
import type { Action, Browser, Observation } from "./browser";
export type Command =
  | { op: "open" | "look" | "close" }
  | { op: "act"; action: Action };
export function channel(runId: string) {
  if (!/^run_[a-f0-9]{12}$/.test(runId)) throw Error("Invalid run id");
  const base = path.join(config.dataDir, runId);
  return { request: base + ".request", response: base + ".response" };
}
export function writePacket(file: string, data: unknown) {
  fs.writeFileSync(file + ".tmp", JSON.stringify(data));
  fs.renameSync(file + ".tmp", file);
}
export async function readPacket<T>(file: string, ms: number): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (fs.existsSync(file)) {
      const body = fs.readFileSync(file, "utf8");
      fs.unlinkSync(file);
      return JSON.parse(body);
    }
    await wait(35);
  }
  throw Error("Local browser connection timed out");
}
export async function bridgedBrowser(runId: string): Promise<Browser> {
  const files = channel(runId);
  async function send<T>(cmd: Command) {
    writePacket(files.request, cmd);
    const reply = await readPacket<{ result: T; failed?: boolean }>(
      files.response,
      20000,
    );
    if (reply.failed) throw Error("Local Chrome failed");
    return reply.result;
  }
  await send({ op: "open" });
  return {
    sessionId: runId,
    viewerUrl: new URL("/?watch=" + runId, config.appUrl).href,
    look: () => send<Observation>({ op: "look" }),
    act: (action) => send<void>({ op: "act", action }),
    close: () => send<void>({ op: "close" }),
  };
}
