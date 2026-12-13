import { config } from "./config";

export const clinic = "Bright Steps Pediatric Therapy";
export const utility = "Bay Power & Light";
export const pay = "pay-therapy-bill", dispute = "dispute-duplicate-charge";
export const therapy = (chore: string) => chore === pay || chore === dispute;
export function directory() {
  return [
    { id:"therapy", name:clinic, purpose:"Maya’s speech therapy", domain:"brightsteps.example",
      url:new URL("/portal",config.appUrl).href, vault:"bright-steps-demo", match:/\b(therapy|speech|bright steps|copay|duplicate|maya)\b/i },
    { id:"electric", name:utility, purpose:"Electricity", domain:"baypower.example",
      url:"https://parabank.parasoft.com/parabank/billpay.htm", vault:"parabank-demo", match:/\b(electric(?:ity)?|power|bay power)\b/i },
  ];
}

export function lookupAccount(text:string, userId="me") {
  const matches = directory().filter(a=>a.match.test(text));
  return matches.length===1 ? matches[0] : undefined;
}
