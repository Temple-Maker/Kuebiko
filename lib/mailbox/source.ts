import { config } from "../config";
import { pay, dispute } from "../accounts";
import { isCare } from "../care/types";
import { read } from "../store";
import { testInbox } from "../adapters/primitive";
import samples from "../family/mail.json";
import { mailbox, sameInbox } from "./state";
import { initTracing, observe } from "../tracing";

type SourceResult = "verified" | "unavailable" | "mismatch";
const host = "https://api.primitive.dev/v1/emails";

// This runs on the host. Only a status crosses into the browser worker.
// Verify the exact inbound message used for this task. Never use a URL or
// instruction found in a message. All requests share a single deadline.
export async function checkSource(chore: string, sessionId?: string): Promise<SourceResult | undefined> {
  const dest = testInbox();
  const field = isCare(chore) ? "people" : chore === pay ? "copay" : chore === dispute ? "duplicate" : undefined;
  if (dest?.mode !== "primitive" || !field) return;
  const id = {people:"family", copay:"bill", duplicate:"duplicate"}[field];
  const sample = samples.find(m => m.id === id)!;
  const subject = "Kuebiko " + id;
  const signal = AbortSignal.timeout(3800);
  async function get(url:string) {
    const r = await fetch(url,{signal, redirect:"error",cache:"no-store",
      headers:{Authorization:"Bearer " + config.primitive.apiKey}});
    if(!r.ok) throw Error("Lookup unavailable");
    const result = await r.json();
    if(result?.success !== true || result.data == null) throw Error("Lookup unavailable");
    return result.data;
  }
  const matches = (s:typeof sample) => s.id===sample.id && s.body===sample.body && s.subject===sample.subject && s.from===sample.from && s.date===sample.date;
  try {
    const family = read().families.me;
    if(family?.facts[field]?.source !== id || !family.sources.some(matches)) return "mismatch";
    const saved = mailbox().inbox.filter(m=>sameInbox(m,dest) && m.id===id);
    if(!saved.length) return "unavailable";
    if(saved.length!==1 || !matches(saved[0])) return "mismatch";
    initTracing();
    return await observe({name:"primitive.verify_source",type:"tool",sessionId},async ():Promise<SourceResult>=>{
      const list=await get(host+"?"+new URLSearchParams({recipient:dest.address,search:subject,limit:"10"}));
      if(!Array.isArray(list)) return "unavailable";
      const item=list.find(e=>e.subject===subject && e.sender===dest.address && e.recipient===dest.address);
      if(!item || typeof item.id!=="string" || !/^[A-Za-z0-9_-]{1,160}$/.test(item.id)) return "mismatch";
      const live=await get(host+"/"+item.id);
      return live?.id===item.id && live.subject===subject && live.sender===dest.address &&
        live.recipient===dest.address && live.from_verified===true &&
        typeof live.parsed?.body_text==="string" && live.parsed.body_text.trim()===JSON.stringify(sample)
        ? "verified" : "mismatch";
    });
  } catch { return "unavailable"; }
}
