import {spawn} from "node:child_process";
import {verifiedMailRequest} from "./mail";
import fs from "node:fs";
import path from "node:path";
import {config} from "../config";
import {id,read,update,now} from "../store";
import {sendPhoton} from "../adapters/photon";
import {resolvePublicUrl} from "./urls";
import {discoverSite} from "./discover";
import {handleWebTurn} from "./interruptions";
import {active,current,get,root,save,type Context,type Intent,type Job,type Progress} from "./state";

export const noMoney=/\b(?:pay|purchase|buy|order now|place (?:an? |the )?order|transfer funds|checkout|check out with|subscribe|renew|donate|deposit|credit card|bank account|wire money)\b/i;
export const secret=/\b(?:password|passcode|api[ _-]?key|cvv|cvc|social security|authentication code|private key|bearer |sk-[a-z]|pho_sk_|prim_|whsec_)|(?:\d[ -]*){13,19}/i;
const timeout=12*60000;
async function normalize(target:string){
 let url=await resolvePublicUrl(target);
 if(!url)return;
 // Google Forms short links can only expand to a public Google Forms view.
 if(new URL(url).hostname==="forms.gle"){
   const r=await fetch(url,{method:"GET",redirect:"manual",signal:AbortSignal.timeout(4000)});
   const dest=r.headers.get("location");
   if(!dest||!/^https:\/\/docs\.google\.com\/forms\/[^?#]*\/viewform(?:\?|$)/.test(dest))return;
   url=await resolvePublicUrl(dest);
 }
 return url;
}
function start(job:Job){
 const dir=path.join(root(),job.id);
 const already=current();
 if(already && active(already.status))return "A web task is still active. Ask for its status or tell me to stop it.";
 if(read().runs.some(r=>!r.endedAt))return "The clinic browser is still open. Finish or stop it first.";
 const {id,by,started}=job;
 save(dir,"request.json",job);
 save(dir,"status.json",{status:"running",detail:"Starting a private browser.",host:new URL(job.url!).hostname,events:0,at:Date.now()});
 save(root(),"current.json",{id,by,started});
 const env:NodeJS.ProcessEnv={NODE_ENV:"production"};
 for(const k of ["HOME","PATH","TMPDIR","SMOLVM","OPENAI_API_KEY","TRACEROOT_API_KEY","TRACEROOT_PROJECT_ID","TRACEROOT_ENABLED","NOTTE_API_KEY","NOTTE_API_URL","NOTTE_REQUEST_ORIGIN"])env[k]=process.env[k];
 const proc=spawn(process.execPath,["--import","tsx","scripts/web-host.ts",dir],{stdio:"ignore",env,timeout:timeout+30000});
 const notify=()=>void reportProgress().catch(()=>{});
 const poll=setInterval(notify,1200);
 poll.unref();
 const ended=()=>{
   clearInterval(poll);
   const status=get<Progress>(dir,"status.json");
   if(!status||!active(status))return notify();
   const committed=fs.existsSync(path.join(dir,"claimed"));
   save(dir,"status.json",{status:committed?"uncertain":"failed",detail:committed?"I lost the browser after submitting. Check the site before trying again.":"I couldn’t finish the browser task. Nothing was confirmed.",events:status.events,at:Date.now()});
   notify();
 };
 proc.once("error",ended);proc.once("exit",ended);
 return "I’m opening "+new URL(job.url!).hostname+". I’ll report back here.";
}
export async function requestWeb(text:string,context:Context,intent:Intent,search:string,signedText=text){
 if(process.env.KUEBIKO_WEB_TASKS!=="1")return "The general browser worker isn’t online yet. I haven’t opened a page.";
 if(!config.notte.apiKey||process.env.NOTTE_PAUSED==="1")return "The live browser is unavailable.";
 if(secret.test(text)||noMoney.test(text))return "I can’t use secrets or make purchases. I haven’t opened a site.";
 if(!["read","fill","submit","book"].includes(intent))return "What would you like me to do on the site?";
 if(intent!=="read" && /\b(don.t|do not|never|without|avoid)\s+(?:send|book|submit|confirm|register|fill|reserve)/i.test(text))intent="fill";
 if(intent==="submit" && !/\b(submit|register|sign me up|send (?:it|the form|my response|(?:a |an )?(?:appointment |callback )?request)|request (?:a |an )?(?:callback|appointment)|ask .{0,24}to call|rsvp|apply)\b/i.test(text)) intent="fill";
 if(intent==="book" && !/\b(book|reserve|schedule|make (?:an? )?appointment)\b/i.test(text))intent="read";
 if(context.by!=="web" && (context.by!=="photon"||!verifiedMailRequest(signedText,context)))return "Please ask from your paired phone or private chat.";
 text=text.replace(/(^|\s)(forms\.gle\/)/ig,"$1https://$2");
 const links=text.match(/https?:\/\/[^\s<>"“”]+/ig)||[];
 if(links.length>1)return "Which single site should I use first?";
 const job:Job={id:id("web"),by:context.by,started:Date.now(),goal:text,intent};
 if(links.length){
   const url=await normalize(links[0]!.replace(/[.,!;)]+$/,"")).catch(()=>undefined);
   if(!url)return "I need a public HTTPS page. Please send its public link without sign-in codes.";
   let trusted=false;
   try{trusted=Object.values(JSON.parse(process.env.KUEBIKO_SITES||"{}")).some(value=>typeof value==="string"&&new URL(value).href===url)}catch{}
   const useContact=trusted && (intent==="submit"||intent==="book") && !/\b(?:without|do not|don.t|never) (?:use|share|include)\b/i.test(text);
   return start({...job,url,useContact});
 }
 if(!search||search.length>160||secret.test(search)||search.includes("@"))return "Which organization or public website should I use?";
 const site=await discoverSite(search);
 const url=site && await normalize(site.url).catch(()=>undefined);
 if(!url)return "I couldn’t verify an official site. Which organization or public link should I try?";
 // A search hit is a proposal, never a source of authority to share data.

 if(current()?.status && active(current()!.status)) return "Finish the current web task first.";
 const dir=path.join(root(),job.id);
 save(dir,"request.json",{...job,url});
 const host=new URL(url).hostname;
 save(dir,"status.json",{status:"needs_input",host,events:0,question:"site",detail:"I found "+host+". Is this the right site? "+url,at:Date.now()});
 save(root(),"current.json",{id:job.id,by:job.by,started:job.started});
 return "I found "+url+"\nIs that the right place? I haven’t shared anything with the site.";
}
export function controlWeb(text:string,context:Context) {
 return handleWebTurn(text,context,{start,secret,noMoney,timeout});
}
export async function reportProgress(){
 const job=current();
 if(!job)return;
 const {meta,dir}=job;
 let s=job.status;
 if(active(s) && Date.now()-meta.started>timeout){
   save(dir,"stop",true);
   const uncertain=fs.existsSync(path.join(dir,"claimed"));
   s={status:uncertain?"uncertain":"failed",detail:uncertain?"I couldn’t verify the result. Check the site before trying again.":"Web task expired.",events:s.events,at:Date.now()};
   save(dir,"status.json",s);
 }
 if(s.status==="running"||s.question==="site")return;
 if(!active(s)){
   for(const name of fs.readdirSync(dir))if(name==="request.json"||name.startsWith("answer-"))fs.rmSync(path.join(dir,name),{force:true});
 }
 const key=meta.id+"-"+s.at;
 try {fs.writeFileSync(path.join(dir,"notice-"+s.at),"",{flag:"wx",mode:0o600});}catch{return;}
 if(meta.by==="photon")await sendPhoton(s.detail,key);
 else update(db=>db.messages.push({id:key,at:now(),channel:"console",direction:"out",text:s.detail}));
}
