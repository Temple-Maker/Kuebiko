import { isCareField } from "@/lib/agent/browser";
import { localBrowser } from "@/lib/agent/chrome";
import {
  channel,
  readPacket,
  writePacket,
  type Command,
} from "@/lib/agent/bridge";
import { read } from "@/lib/store";
import { directory } from "@/lib/accounts";
import { demo } from "@/lib/portal/fixture";
import type { Browser } from "@/lib/agent/browser";

const run = read().runs.find((r) => r.id === process.env.KUEBIKO_RUN_ID);
if (!run?.ticket) throw Error("Missing local run");
const url = new URL(directory()[0].url);
if (run.care) url.pathname = "/clinic";
url.searchParams.set("ticket", run.ticket);
if (run.trap) url.searchParams.set("trap", run.trap);
const files = channel(run.id);
let browser: Browser | undefined;
try {
  for (;;) {
    const cmd = await readPacket<Command>(files.request, 1200000);
    if (cmd.op === "open" && !browser)
      browser = await localBrowser(url.href, run.id, run.care);
    if (!browser) throw Error("No open browser");
    let result;
    if (cmd.op === "look") result = await browser.look();
    if (cmd.op === "act") {
      const op = cmd.action.operation;
      if (
        op !== "reason" &&
        op !== "click" &&
        !isCareField(op) &&
        !Object.hasOwn(demo, op)
      )
        throw Error("Unknown action");
      await browser.act(cmd.action);
    }
    writePacket(files.response, { result });
    if (cmd.op === "close") break;
  }
} catch {
  writePacket(files.response, { failed: true });
  process.exitCode = 1;
} finally {
  await browser?.close();
}
