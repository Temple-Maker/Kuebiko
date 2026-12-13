import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { beforeEach, expect, it, vi } from "vitest";
import { simulateOnce } from "@/lib/autonomy/practice-submit";
import { config } from "@/lib/config";

const types = ["text", "email", "tel", "textarea", "checkbox"];
const chrome = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  chromium.executablePath(),
].find((candidate) => candidate && fs.existsSync(candidate));
let shape: string;

beforeEach(() => {
  const original = config.dataDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-practice-"));
  config.dataDir = dir;
  shape = path.join(dir, "field-rehearsal", "shape.json");
  fs.mkdirSync(path.dirname(shape), { mode: 0o700 });
  fs.writeFileSync(shape, JSON.stringify({ types }), { mode: 0o600 });
  const network = vi.fn().mockRejectedValue(Error("Offline"));
  vi.stubGlobal("fetch", network);
  return () => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    config.dataDir = original;
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

it.skipIf(!chrome)("accepts a fictional phone in an offline Chrome replica without persisting a result", async () => {
  vi.stubEnv("CHROME_PATH", chrome);
  const reordered = JSON.stringify({ types: [...types].reverse() });
  fs.writeFileSync(shape, reordered);
  expect(await simulateOnce("0199")).toBe(true);
  expect(fs.readFileSync(shape, "utf8")).toBe(reordered);
  expect(fs.readdirSync(path.dirname(shape))).toEqual(["shape.json"]);
  expect(fs.readdirSync(config.dataDir)).toEqual(["field-rehearsal"]);
}, 30_000);

it("requires a four-digit reserved suffix before launching Chrome", async () => {
  const launch = vi.spyOn(chromium, "launch").mockRejectedValue(Error("Unexpected launch"));
  for (const suffix of ["", "0099", "0200", "010", "01000", "2025550142", " 0142", "0142\n", "01４２", 142, ["0142"]])
    expect(await simulateOnce(suffix as string)).toBe(false);
  expect(launch).not.toHaveBeenCalled();
});

it("rejects missing, duplicate, extra or untrusted controls without a launch", async () => {
  const launch = vi.spyOn(chromium, "launch").mockRejectedValue(Error("Unexpected launch"));
  for (const raw of [
    "{",
    JSON.stringify({ types: types.slice(0, -1) }),
    JSON.stringify({ types: ["checkbox", ...types.slice(1)] }),
    JSON.stringify({ types: [...types, "submit"] }),
    JSON.stringify({ types, value: "0142" }),
    JSON.stringify({ types: ['text" autofocus', ...types.slice(1)] }),
    `{"types":[],"types":${JSON.stringify(types)}}`,
  ]) {
    fs.writeFileSync(shape, raw);
    expect(await simulateOnce("0142")).toBe(false);
  }
  fs.unlinkSync(shape);
  expect(await simulateOnce("0142")).toBe(false);
  expect(launch).not.toHaveBeenCalled();
});

// Read-only observations. No navigation, fill, click, check or event API.
function probe(fault = "") {
  let phone = "";
  const abort = vi.fn();
  let block: (request: { abort: typeof abort }) => void;
  const page = {
    setDefaultTimeout: vi.fn(),
    route: vi.fn(async (_pattern, handler) => { block = handler; }),
    setContent: vi.fn(async (html: string) => {
      phone = /<input[^>]*type="tel"[^>]*value="([0-9]+)"/.exec(html)?.[1] ?? "";
      if (fault === "request") block({ abort });
    }),
    locator(selector: string) {
      if (selector === 'input[type="tel"]:required:invalid')
        return { count: async () => Number(!phone || fault === "invalid") };
      if (selector === 'input[type="tel"]:required:valid')
        return { count: async () => Number(!!phone && fault !== "constraint removed") };
      if (selector !== "fieldset > *") throw Error("Unexpected locator");
      return {
        count: async () => types.length,
        nth(i: number) {
          const type = types[i];
          return {
            getAttribute: async () => type === "textarea" ? null : type,
            isChecked: async () => fault === "checked",
            isDisabled: async () => fault !== "enabled",
            inputValue: async () => {
              if (type === "tel") return fault === "wrong number" ? "2025550170" : phone;
              return type === fault ? "unexpected" : "";
            },
          };
        },
      };
    },
  };
  const browser = { newPage: vi.fn(async () => page), close: vi.fn(async () => {}) };
  vi.spyOn(chromium, "launch").mockResolvedValue(browser as unknown as Browser);
  const receive = vi.fn();
  vi.stubGlobal("URLSearchParams", class extends URLSearchParams {
    constructor(...args: ConstructorParameters<typeof URLSearchParams>) {
      super(...args);
      receive(this.toString());
    }
  });
  return { browser, page, abort, receive };
}

it("restores the phone in inert markup and returns only the local acceptance flag", async () => {
  const { browser, page, receive } = probe();
  expect(await simulateOnce("0100")).toBe(true);
  expect(browser.newPage).toHaveBeenCalledWith(expect.objectContaining({
    offline: true, javaScriptEnabled: false, serviceWorkers: "block",
  }));
  expect(page.route).toHaveBeenCalledWith("**/*", expect.any(Function));
  expect(page.route).toHaveBeenCalledBefore(page.setContent);
  expect(page.setContent).toHaveBeenCalledOnce();
  const html = page.setContent.mock.calls[0][0];
  expect(html).not.toMatch(/<(?:script|form|button|a\b)|\bon\w+\s*=|type="submit"|https?:/i);
  expect(html).toMatch(/<input type="tel"[^>]*value="2025550100"/);
  expect(html).toMatch(/<input type="checkbox"[^>]*disabled/);
  expect(browser.close).toHaveBeenCalledOnce();
  expect(browser.close).toHaveBeenCalledBefore(receive);
  expect(receive).toHaveBeenCalledExactlyOnceWith("text=&email=&tel=2025550100&textarea=");
});

it.each([
  "enabled", "checked", "request", "wrong number", "invalid", "constraint removed",
  "text", "email", "textarea", "checkbox",
])("refuses local acceptance and closes the replica on %s", async (fault) => {
  const { browser, abort, receive } = probe(fault);
  expect(await simulateOnce("0142")).toBe(false);
  expect(receive).not.toHaveBeenCalled();
  if (fault === "request") expect(abort).toHaveBeenCalledOnce();
  expect(browser.close).toHaveBeenCalledOnce();
});
