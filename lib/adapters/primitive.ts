import { config } from "../config";
import { read } from "../store";
import { ingest, type Mail } from "../family/record";
import samples from "../family/mail.json";

export type PrimitiveEvent = {
  event:string;
  email?:{ id:string;received_at:string;headers:{from:string;subject:string};parsed:{body_text:string} };
};
export async function recordInboundEmail(evt:PrimitiveEvent){
  if(evt.event!=="email.received" || !evt.email?.parsed?.body_text) return;
  const {id,headers,parsed,received_at}=evt.email;
  const from=(/<([^<>]+)>$/.exec(headers.from)?.[1]||headers.from).trim().toLowerCase();
  // The only forwarded envelopes we unwrap are byte-matched synthetic fixtures.
  const fixture=from===config.primitive.from.toLowerCase()&&samples.find(m=>headers.subject==="Kuebiko "+m.id&&parsed.body_text.trim()===JSON.stringify(m));
  await ingest(fixture||{id,from,date:received_at,subject:headers.subject,body:parsed.body_text});
}
export async function sendFixture(mail:Mail) {
  const {from,apiKey}=config.primitive;
  if(!apiKey || !/^[^@\s]+@[\w.-]+\.primitive\.email$/i.test(from)) throw Error("Use a dedicated managed Primitive test inbox.");
  const response=await fetch("https://api.primitive.dev/v1/send-mail",{
    method:"POST",headers:{Authorization:"Bearer "+apiKey,"Content-Type":"application/json"},
    body:JSON.stringify({from,to:from,subject:"Kuebiko "+mail.id,body_text:JSON.stringify(mail)})
  });
  if(!response.ok) throw Error("Primitive returned "+response.status);
}
export function latestInboundEmails(n=3) {
  return read().families.me?.sources.slice(-n).map(s=>({subject:s.subject,date:s.date}))||[];
}
