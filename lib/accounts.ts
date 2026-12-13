import { read } from "./store";
import { config } from "./config";

export const clinic = "Bright Steps Pediatric Therapy";
export const utility = "Bay Power & Light";
export const pay = "pay-therapy-bill",
  dispute = "dispute-duplicate-charge";
export const therapy = (chore: string) => chore === pay || chore === dispute;
export function directory() {
  return [
    {
      id: "therapy",
      name: clinic,
      purpose: "Maya’s speech therapy",
      domain: "brightsteps.example",
      url: new URL("/portal", config.appUrl).href,
      vault: "bright-steps-demo",
      match: /\b(therapy|speech|bright steps|copay|duplicate|maya)\b/i,
    },
    {
      id: "electric",
      name: utility,
      purpose: "Electricity",
      domain: "baypower.example",
      url: "https://parabank.parasoft.com/parabank/billpay.htm",
      vault: "parabank-demo",
      match: /\b(electric(?:ity)?|power|bay power)\b/i,
    },
  ];
}

export function lookupAccount(text: string, userId = "me") {
  const matches = directory().filter((a) => a.match.test(text));
  if (matches.length !== 1) return;
  const account = matches[0],
    facts = read().families[userId]?.facts;
  const saved = facts?.[account.id as "therapy" | "electric"];
  if (
    saved?.payee !== account.name ||
    saved.portal !== account.url ||
    saved.vault !== account.vault
  )
    return;
  return {
    ...account,
    url: saved.portal,
    name: saved.payee,
    vault: saved.vault,
    amountUsd: facts?.copay?.amountUsd,
  };
}
