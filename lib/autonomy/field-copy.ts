import fs from "node:fs";
import path from "node:path";
import { chromium, type Page } from "playwright-core";
import { z } from "zod";
import { config } from "../config";

// The replica never receives a source page, labels, attributes or form data.
const controls = {
  text: '<input type="text" readonly>',
  email: '<input type="email" readonly>',
  // Only the local missing-phone rule is simulated. A passing field here
  // provides no evidence about the clinic's server-side validation.
  tel: '<input type="tel" required autocomplete="off">',
  textarea: "<textarea readonly></textarea>",
  checkbox: '<input type="checkbox" value="" disabled>',
};
type Field = keyof typeof controls;
const allowed = Object.keys(controls) as Field[];
const shape = z.strictObject({
  types: z
    .array(z.enum(allowed))
    .length(allowed.length)
    .refine((types) => new Set(types).size === allowed.length),
});

function readShape() {
  const dir = path.join(config.dataDir, "field-rehearsal");
  if (!fs.lstatSync(dir).isDirectory()) return;
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(
    path.join(dir, "shape.json"),
    O_RDONLY | O_NOFOLLOW | O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > 4096) return;
    const source = fs.readFileSync(fd, "utf8");
    // JSON.parse would otherwise silently keep the last of duplicate keys.
    if (source.indexOf(":") !== source.lastIndexOf(":")) return;
    return shape.parse(JSON.parse(source)).types;
  } finally {
    fs.closeSync(fd);
  }
}

// Never return a snapshot unless every control matches the expected state.
// Omit the disabled SMS control from the values a simulation can receive.
async function verifiedValues(
  page: Page,
  types: Field[],
  phone: string,
  practice: boolean,
) {
  const fields = page.locator("fieldset > *");
  if ((await fields.count()) !== types.length) return;
  const values = new Map<Field, string>();
  for (const [i, type] of types.entries()) {
    const field = fields.nth(i);
    const expectedType = type === "textarea" ? null : type;
    if ((await field.getAttribute("type")) !== expectedType) return;
    const value = await field.inputValue();
    if (value !== (type === "tel" ? phone : "")) return;
    if (type === "checkbox") {
      if ((await field.isChecked()) || (practice && !(await field.isDisabled())))
        return;
    } else {
      values.set(type, value);
    }
  }
  return values;
}

async function inspectReplica(digits: string, practice: boolean) {
  if (typeof digits !== "string" || !/^20255501[0-9]{2}$/.test(digits))
    return;
  try {
    const types = readShape();
    if (!types) return;
    const systemChrome =
      process.platform === "darwin"
        ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        : "/usr/bin/chromium";
    const browser = await chromium.launch({
      executablePath:
        process.env.CHROME_PATH ||
        (fs.existsSync(systemChrome)
          ? systemChrome
          : chromium.executablePath()),
      headless: true,
      timeout: 10_000,
      args: [
        "--disable-background-networking",
        "--host-resolver-rules=MAP * ~NOTFOUND",
      ],
      env: {
        HOME: process.env.HOME,
        PATH: process.env.PATH,
        TMPDIR: process.env.TMPDIR,
      },
    });
    try {
      const page = await browser.newPage({
        offline: true,
        javaScriptEnabled: false,
        serviceWorkers: "block",
      });
      page.setDefaultTimeout(3000);
      let attemptedRequest = false;
      await page.route("**/*", (route) => {
        attemptedRequest = true;
        return route.abort();
      });
      // A later practice attempt starts from the corrected state without
      // dispatching input events. Only the reserved digits above enter HTML.
      const markup = types.map((type) =>
        practice && type === "tel"
          ? controls.tel.replace(">", ` value="${digits}">`)
          : controls[type],
      ).join("");
      // No form owner or submit control. Nothing in this fieldset can submit.
      await page.setContent(`<!doctype html>
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; base-uri 'none'; form-action 'none'">
        <fieldset>${markup}</fieldset>`);
      const missing = page.locator('input[type="tel"]:required:invalid');
      const valid = page.locator('input[type="tel"]:required:valid');
      if (!practice) {
        if (
          !(await verifiedValues(page, types, "", false)) ||
          (await missing.count()) !== 1 ||
          (await valid.count()) !== 0 ||
          attemptedRequest
        ) return;
        await page.locator('input[type="tel"]').fill(digits);
      }
      const values = await verifiedValues(page, types, digits, practice);
      if (
        !values ||
        (await missing.count()) !== 0 ||
        (await valid.count()) !== 1 ||
        attemptedRequest
      ) return;
      return values;
    } finally {
      await browser.close();
    }
  } catch {
    return;
  }
}

export async function applyReplica(digits: string): Promise<boolean> {
  return !!(await inspectReplica(digits, false));
}

export async function practiceValues(digits: string) {
  return inspectReplica(digits, true);
}
