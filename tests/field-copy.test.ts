import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium, type Browser } from "playwright-core";
import { beforeEach, expect, it, vi } from "vitest";
import { applyReplica } from "@/lib/autonomy/field-copy";
import { config } from "@/lib/config";

const types = ["text", "email", "tel", "textarea", "checkbox"];
const reordered = ["checkbox", "textarea", "text", "email", "tel"];
const number = "2025550142";
const chrome = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  chromium.executablePath(),
].find((candidate) => candidate && fs.existsSync(candidate));
let shape: string;

beforeEach(() => {
  const original = config.dataDir;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-field-copy-"));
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

it.skipIf(!chrome).each([
  { digits: "2025550100", order: types },
  { digits: "2025550199", order: reordered },
])("verifies a blank Chromium replica in DOM order $order without saving values", async ({ digits, order }) => {
  vi.stubEnv("CHROME_PATH", chrome);
  const original = JSON.stringify({ types: order });
  fs.writeFileSync(shape, original);
  expect(await applyReplica(digits)).toBe(true);
  expect(fs.readFileSync(shape, "utf8")).toBe(original);
  expect(fs.readdirSync(config.dataDir)).toEqual(["field-rehearsal"]);
  expect(fs.readdirSync(path.dirname(shape))).toEqual(["shape.json"]);
}, 30_000);

it("requires exactly ten fictional digits before launching Chromium", async () => {
  const launch = vi.spyOn(chromium, "launch").mockRejectedValue(Error("Unexpected launch"));
  for (const value of [
    "", "20255501", "0005550100", "2025550000", "+12025550142", "(202) 555-0142",
    number + "\n", number + "0", "20255501４２", Number(number), [number],
  ]) expect(await applyReplica(value as string)).toBe(false);
  expect(launch).not.toHaveBeenCalled();
});

it("returns only a failure flag if local Chromium is unavailable", async () => {
  vi.spyOn(chromium, "launch").mockRejectedValue(new Error("Chromium unavailable"));
  expect(await applyReplica(number)).toBe(false);
});

it("rejects malformed, incomplete or extra data before launching Chromium", async () => {
  const launch = vi.spyOn(chromium, "launch").mockRejectedValue(Error("Unexpected launch"));
  for (const data of [
    "{", "null", JSON.stringify(types), JSON.stringify({ types, value: number }),
    `{"types":[],"types":${JSON.stringify(types)}}`,
    JSON.stringify({ types: types.slice(1) }),
    JSON.stringify({ types: [...types, "submit"] }),
    JSON.stringify({ types: ["tel", ...types.slice(1)] }),
    JSON.stringify({ types: ['text"><script>', ...types.slice(1)] }),
    JSON.stringify({ types: [null, ...types.slice(1)] }),
  ]) {
    fs.writeFileSync(shape, data);
    expect(await applyReplica(number)).toBe(false);
  }
  fs.unlinkSync(shape);
  expect(await applyReplica(number)).toBe(false);
  const other = path.join(config.dataDir, "other.json");
  fs.writeFileSync(other, JSON.stringify({ types }));
  fs.symlinkSync(other, shape);
  expect(await applyReplica(number)).toBe(false);
  expect(launch).not.toHaveBeenCalled();
});

// Inject inconsistent observations that the static offline page cannot
// produce on its own. No click, check, submit or navigation API is provided.
function browserProbe(fault = "") {
  let phone = "";
  const fill = vi.fn(async (value: string) => { phone = value; });
  const abort = vi.fn();
  let block: (request: { abort: typeof abort }) => void;
  const page = {
    route: vi.fn(async (_pattern, handler) => { block = handler; }),
    setDefaultTimeout: vi.fn(),
    setContent: vi.fn(async (_html: string) => {
      if (fault === "network") block({ abort });
    }),
    locator(selector: string) {
      if (selector === 'input[type="tel"]') return { fill };
      const invalid = () => (!phone && fault !== "not initially missing") ||
        fault === "still missing";
      if (selector === 'input[type="tel"]:required:invalid')
        return { count: async () => Number(invalid()) };
      if (selector === 'input[type="tel"]:required:valid')
        return { count: async () => Number(!invalid() && fault !== "constraint removed") };
      if (selector !== "fieldset > *") throw Error("Unexpected field");
      return {
        count: async () => types.length,
        nth(index: number) {
          const type = types[index];
          return {
            getAttribute: async () => type === "textarea" ? null : type,
            isChecked: async () => fault === "checked before" || (!!phone && fault === "checked after"),
            inputValue: async () => {
              if (fault === "read failure") throw Error("Unavailable");
              if (type === "tel") {
                if (!phone && fault === "prefilled") return "2025550171";
                if (phone && fault === "wrong number") return "2025550172";
                return phone;
              }
              return phone && fault === type ? "changed" : "";
            },
          };
        },
      };
    },
  };
  const browser = { newPage: vi.fn(async () => page), close: vi.fn(async () => {}) };
  vi.spyOn(chromium, "launch").mockResolvedValue(browser as unknown as Browser);
  return { page, browser, fill, abort };
}

it("blocks requests before creating the fieldset and fills only the phone once", async () => {
  const { page, browser, fill } = browserProbe();
  expect(await applyReplica(number)).toBe(true);
  expect(browser.newPage).toHaveBeenCalledWith(expect.objectContaining({
    offline: true, javaScriptEnabled: false, serviceWorkers: "block",
  }));
  expect(page.route).toHaveBeenCalledWith("**/*", expect.any(Function));
  expect(page.route).toHaveBeenCalledBefore(page.setContent);
  expect(page.setContent.mock.calls[0][0]).toContain('type="tel" required');
  expect(page.setContent.mock.calls[0][0]).not.toMatch(/<(?:form|button|script)|https?:|20255501/i);
  expect(fill).toHaveBeenCalledExactlyOnceWith(number);
  expect(browser.close).toHaveBeenCalledTimes(1);
});

it.each([
  "prefilled", "checked before", "read failure", "network", "wrong number",
  "text", "email", "textarea", "checkbox", "checked after",
  "not initially missing", "still missing", "constraint removed",
])("fails closed and discards the replica on %s", async (fault) => {
  const { browser, fill, abort } = browserProbe(fault);
  expect(await applyReplica(number)).toBe(false);
  const early = ["prefilled", "checked before", "read failure", "network", "not initially missing"].includes(fault);
  expect(fill).toHaveBeenCalledTimes(early ? 0 : 1);
  if (fault === "network") expect(abort).toHaveBeenCalledTimes(1);
  expect(browser.close).toHaveBeenCalledTimes(1);
});
