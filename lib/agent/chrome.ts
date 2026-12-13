import type { CareRequest } from "../care/types";
import { isCareField } from "./browser";
import { chromium } from "playwright-core";
import fs from "node:fs";
import path from "node:path";
import { config } from "../config";
import { demo } from "../portal/fixture";
import { checkedPage, reason, scan, selector, type Browser } from "./browser";

export function previewPath(runId: string) {
  return path.join(config.dataDir, runId + ".jpg");
}
export async function localBrowser(
  url: string,
  runId: string,
  care?: CareRequest,
): Promise<Browser> {
  const browser = await chromium.launch({
    executablePath:
      process.env.CHROME_PATH ||
      (process.platform === "darwin"
        ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        : "/usr/bin/chromium"),
  });
  const snapshot = previewPath(runId);
  const close = async () => {
    await browser.close();
    fs.rmSync(snapshot, { force: true });
  };
  try {
    const page = await browser.newPage({
      viewport: { width: 430, height: 760 },
    });
    page.setDefaultTimeout(8000);
    await page.route("**/*", (route) => {
      const u = new URL(route.request().url());
      return u.origin === new URL(url).origin &&
        u.pathname === new URL(url).pathname &&
        ["/portal", "/clinic"].includes(u.pathname)
        ? route.continue()
        : route.abort();
    });
    await page.goto(url);
    return {
      sessionId: runId,
      viewerUrl: new URL("/?watch=" + runId, config.appUrl).href,
      close,
      async look() {
        await page.waitForLoadState("domcontentloaded");
        const view = checkedPage(
          (await page.evaluate(scan)) as Parameters<typeof checkedPage>[0],
          url,
        );
        if (!process.env.KUEBIKO_EVAL) {
          const picture = await page.screenshot({
            type: "jpeg",
            quality: 70,
            mask: [
              page.locator("input:not([type=checkbox],[type=radio]),textarea"),
            ],
            maskColor: "#dae5eb",
          });
          fs.writeFileSync(snapshot + ".tmp", picture);
          fs.renameSync(snapshot + ".tmp", snapshot);
        }
        return view;
      },
      async act({ ref, operation }) {
        const target = page.locator(selector(ref));
        if (operation === "click") await target.click();
        else if (isCareField(operation)) {
          if (!care || new URL(url).pathname !== "/clinic")
            throw Error("Missing request");
          await target.fill(care[operation]);
        } else
          await target.fill(operation === "reason" ? reason : demo[operation]);
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
