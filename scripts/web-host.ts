// Host broker for one authenticated request. Neither the browser session
// nor the parent's data directory is mounted inside the planner's VM.
import fs from "node:fs";
import path from "node:path";
import {spawn,type ChildProcess} from "node:child_process";
import {randomUUID} from "node:crypto";
import {setTimeout as sleep} from "node:timers/promises";
import {openWeb} from "../lib/autonomy/browser";
import {resolvePublicUrl} from "../lib/autonomy/urls";
import {metric} from "../lib/autonomy/model";
import {operate,type Decision,type OperatorIO} from "../lib/autonomy/operator";
import {get,save,type Job,type Progress} from "../lib/autonomy/state";
import {flushTraces} from "../lib/tracing";

const dir=path.resolve(process.argv[2]);
const job=get<Job>(dir,"request.json");
if(!job?.url || job.id!==path.basename(dir) || !/^web_[a-f0-9]{12}$/.test(job.id))process.exit(2);
const url=job.url;
const host=new URL(url).hostname;
const scratch=path.join(dir,"planner");
const claimed=path.join(dir,"claimed");
const deadline=job.started+8*60_000;
let browser:Awaited<ReturnType<typeof openWeb>>|undefined;
let guest:ChildProcess|undefined;
let stopped=false, dead=false, events=0;
const notes:Promise<void>[]=[];
const running="I’m working on the page.";
function emit(status:Progress["status"], detail:string,question?:string){
 const value:Progress={status,detail,question,at:Date.now(),host,events};
 if(status==="running"||status==="needs_input")value.viewerUrl=browser?.viewerUrl;
 save(dir,"status.json",value);
}
function check(){
 if(fs.existsSync(path.join(dir,"stop")))stopped=true;
 if(stopped||Date.now()>=deadline)throw Error("Stopped");
}
async function waitFor(predicate:()=>boolean,ms:number){
 const end=Date.now()+ms;
 while(!predicate()){
   check();
   if(dead||Date.now()>=end)throw Error("Timed out");
   await sleep(180);
 }
 check();
}
async function decide(input:unknown){
 if(!guest){
   fs.mkdirSync(scratch,{mode:0o700});
   const env:NodeJS.ProcessEnv={NODE_ENV:"production"};
   for(const k of ["PATH","HOME","TMPDIR","SMOLVM","OPENAI_API_KEY"])env[k]=process.env[k];
   guest=spawn("bash",["smol/web.sh",scratch],{env,stdio:"ignore"});
   guest.on("error",()=>{dead=true}).on("exit",()=>{dead=true});
   await waitFor(()=>fs.existsSync(path.join(scratch,"ready")),45_000);
 }
 save(scratch,"request",input);
 const file=path.join(scratch,"reply");
 await waitFor(()=>fs.existsSync(file),24_000);
 const reply=get<Decision>(scratch,"reply");
 fs.unlinkSync(file);
 if(!reply?.args||!["act","ask","read","stop"].includes(reply.name))throw Error("Planner unavailable");
 notes.push(metric("web_plan",{choice:reply.name,inputTokens:Number(reply.inputTokens)||0,outputTokens:Number(reply.outputTokens)||0},job!.id));
 return reply;
}
const io:OperatorIO={
 check,decide,
 claim(){
   check();
   fs.writeFileSync(claimed,"",{mode:0o600,flag:"wx"});
   check();
 },
 async ask(detail){
   const question=randomUUID();
   emit("needs_input",detail,question);
   const answerFile="answer-"+question;
   await waitFor(()=>fs.existsSync(path.join(dir,answerFile)),4*60_000);
   const answer=get<string>(dir,answerFile);
   fs.unlinkSync(path.join(dir,answerFile));
   if(!answer||typeof answer!=="string")throw Error("No answer");
   emit("running",running);
   return answer;
 },
 progress(action){
   events++;
   emit("running",action==="verify"?"I’m checking for a receipt.":running);
   notes.push(metric("web_step",{step:events,action},job!.id));
 },
 wait:()=>sleep(800)
};
try{
 check();
 if(await resolvePublicUrl(url)!==url)throw Error("Invalid site");
 if(job.useContact){
   const saved=get<Record<string,string>>(path.dirname(path.dirname(dir)),"preferences.json");
   io.contact={name:saved?.name,email:saved?.email,phone:saved?.phone};
 }
 browser=await openWeb(url);
 const result=await operate(job,browser,io);
 emit(result.status,result.detail);
 notes.push(metric("web_result",{outcome:result.status,claimed:fs.existsSync(claimed),events},job.id));
}catch{
 const sent=fs.existsSync(claimed);
 emit(sent?"uncertain":"failed",sent?"I couldn’t verify the result. Check the site before trying again.":stopped?"I stopped before submitting.":Date.now()>=deadline?"The browser timed out before submission.":"I couldn’t finish this on the public page. I didn’t submit.");
 notes.push(metric("web_result",{outcome:sent?"uncertain":"failed",claimed:sent,events},job.id));
}finally{
 if(guest)save(scratch,"exit",true);
 await browser?.close().catch(()=>{});
 await Promise.allSettled(notes);
 await flushTraces();
 if(guest&&!dead)await Promise.race([new Promise(r=>guest!.once("exit",r)),sleep(3000)]);
 if(dead)fs.rmSync(scratch,{recursive:true,force:true});
 else if(guest)for(const name of ["request","reply","reply.tmp"])fs.rmSync(path.join(scratch,name),{force:true});
}
