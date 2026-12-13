import fs from "node:fs";
import { previewPath } from "@/lib/agent/chrome";
export async function GET(_:Request,{params}:{params:Promise<{id:string}>}) {
  const {id}=await params;
  if(/^run_[a-f0-9]{12}$/.test(id)) {
    try {return new Response(fs.readFileSync(previewPath(id)),{headers:{"content-type":"image/jpeg","cache-control":"no-store"}});} catch {}
  }
  return new Response(null,{status:404});
}
