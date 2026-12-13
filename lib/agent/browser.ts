import type { CareRequest } from "../care/types";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { config } from "../config";
import { ensureProfile, notte, stopSession } from "../notte";
import { demo, type VaultField } from "../portal/fixture";
import { observe } from "../tracing";
import { read, update } from "../store";

export type Control = {
  ref: string;
  label: string;
  type: string;
  checked: boolean;
  filled: boolean;
};
export type Observation = { text: string; controls: Control[] };
export const careFields = ["child", "parent", "detail"] as const;
export type CareField = (typeof careFields)[number];
export function isCareField(key: string): key is CareField {
  return careFields.some((k) => k === key);
}
export type Action = {
  ref: string;
  operation: "click" | VaultField | CareField | "reason";
};
export type Browser = {
  viewerUrl: string;
  sessionId: string;
  look: () => Promise<Observation>;
  act: (action: Action) => Promise<void>;
  close: () => Promise<void>;
};
export const reason =
  "Duplicate charge for the same speech therapy session as BS-104.";

// Inventory only visible controls. No input values, page URLs or HTML reach the planner.
export const scan = `(() => {
  const controls = Array.from(document.querySelectorAll('input,textarea,button,a[href],select'))
    .filter(e => e.getClientRects().length && !e.disabled)
    .map((e,i) => {
      const ref = 'f'+i;
      e.setAttribute('data-florence',ref);
      const label = e.getAttribute('aria-label') || e.labels?.[0]?.innerText || e.innerText || e.placeholder || '';
      return {ref, label:label.trim(), type:e.type || e.tagName.toLowerCase(),
        checked:!!e.checked, filled:!!e.value};
    });
  return {text:document.body.innerText.slice(0,2400), controls,
    origin:location.origin, path:location.pathname};
})()`;
export function selector(ref: string) {
  if (!/^f\d+$/.test(ref)) throw Error("Unknown control.");
  return '[data-florence="' + ref + '"]';
}
export function checkedPage(
  raw: Observation & { origin: string; path: string },
  url: string,
): Observation {
  const expected = new URL(url);
  if (raw.origin !== expected.origin || raw.path !== expected.pathname)
    throw Error("Left the saved billing portal.");
  return { text: raw.text, controls: raw.controls };
}
const command = promisify(execFile);

async function provision(url: string, userId: string) {
  if (!url.startsWith("https://"))
    throw Error("Set APP_URL to a public HTTPS portal for Notte.");
  const existing = read().users.find((u) => u.id === userId)?.billingVault;
  const origin = new URL(url).origin;
  if (existing?.origin === origin) return existing.id;
  const vaults = notte().vaults;
  const { vault_id: id } = await vaults.create({
    name: "Kuebiko synthetic Bright Steps",
  });
  await vaults.credentialsAdd(id, {
    url: origin,
    credentials: { email: demo.email, password: demo.password },
  });
  await vaults.creditCardSet(id, {
    credit_card: {
      card_number: demo.card_number,
      card_holder_name: demo.card_holder_name,
      card_cvv: demo.card_cvv,
      card_full_expiration: demo.card_expiration,
    },
  });
  update((db) => {
    db.users.find((u) => u.id === userId)!.billingVault = { id, origin };
  });
  return id;
}

export async function cloudBrowser(
  url: string,
  userId: string,
  care?: CareRequest,
): Promise<Browser> {
  if (new URL(url).protocol !== "https:")
    throw Error("Set APP_URL to a public HTTPS portal for Notte.");
  const profileId = await ensureProfile(userId);
  const vault_id = await provision(url, userId);
  const sessions = notte().sessions;
  const session = await sessions.start({
    vault_id,
    profile: { id: profileId, persist: false },
    viewport_width: 430,
    viewport_height: 740,
    idle_timeout_minutes: 12,
    max_duration_minutes: 25,
  });
  const sid = session.session_id;
  const close = async () => {
    await stopSession(sid);
  };
  try {
    const r = await sessions.execute(sid, { type: "goto", url });
    if (!r.success || !session.viewer_url)
      throw Error("Could not open a live billing session.");
    return {
      sessionId: sid,
      viewerUrl: session.viewer_url,
      close,
      async look() {
        await observe({ name: "notte.observe", type: "tool" }, async () => {
          await sessions.observe(sid, {});
        });
        const result = await sessions.execute(sid, {
          type: "evaluate_js",
          code: scan,
        });
        const raw = (result.data as { markdown?: string })?.markdown;
        if (!result.success || !raw) throw Error("Could not read the portal.");
        return checkedPage(JSON.parse(raw), url);
      },
      async act({ ref, operation }) {
        const target = selector(ref);
        if (isCareField(operation)) {
          if (!care || new URL(url).pathname !== "/clinic")
            throw Error("Missing request");
          const result = await sessions.execute(sid, {
            type: "fill",
            selector: target,
            value: care[operation],
          });
          if (!result.success)
            throw Error("I couldn't enter one of the form fields.");
          return;
        }
        if (operation !== "click" && operation !== "reason") {
          // The named field is resolved server side by the attached Notte vault.
          const { stdout } = await command(
            process.env.NOTTE_BIN || "notte",
            [
              "page",
              "fill",
              "--session-id",
              sid,
              target,
              "--vault-field",
              operation,
              "--clear",
              "--timeout",
              "30",
              "-o",
              "json",
            ],
            {
              timeout: 35000,
              env: {
                NODE_ENV: process.env.NODE_ENV,
                PATH: process.env.PATH,
                HOME: process.env.HOME,
                NOTTE_API_URL: "https://api.notte.cc",
                NOTTE_REQUEST_ORIGIN: "cli",
                NOTTE_API_KEY: config.notte.apiKey,
                SSL_CERT_FILE: process.env.SSL_CERT_FILE,
              },
            },
          ).catch(() => {
            throw Error("Notte vault fill failed.");
          });
          // The CLI can exit successfully even when the vault refused the field.
          let filled = false;
          try {
            filled = JSON.parse(stdout).success === true;
          } catch {}
          if (!filled)
            throw Error(
              "Notte vault did not confirm the " +
                operation.replaceAll("_", " ") +
                " field. I stopped.",
            );
          return;
        }
        const r = await sessions.execute(
          sid,
          operation === "click"
            ? { type: "click", selector: target }
            : { type: "fill", selector: target, value: reason },
        );
        if (!r.success)
          throw Error("Notte could not use the observed control.");
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
