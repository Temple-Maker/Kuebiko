import { read } from "@/lib/store";
import { config } from "@/lib/config";
import { spentTodayUsd } from "@/lib/trust/approvals";
export const dynamic="force-dynamic";
export async function GET() {
  const db=read();
  return Response.json({
    runs:db.runs.slice(-15).reverse().map(({id,status,startedAt,summary,error,choreId,receipt,mode,steps,viewerUrl})=>({
      id,status,startedAt,summary,error,choreId,receipt,mode,
      viewerUrl:status==="running"||status==="waiting_approval"?viewerUrl:undefined,
      events:steps.filter(s=>typeof s.output==="string"&&s.tool!=="observe").map(s=>String(s.output))
    })),
    family:db.families.me,
    messages:db.messages.filter(m=>m.channel!=="email").slice(-60),
    limits:{single:config.trust.maxPerPaymentUsd,daily:config.trust.maxDailyUsd,spent:spentTodayUsd()},
    photon:!config.photon.mock,lessons:db.lessons.slice(-3).map(l=>l.text)
  },{headers:{"Cache-Control":"no-store"}});
}
