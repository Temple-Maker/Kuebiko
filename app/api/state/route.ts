import { citationFields, sourceEnvelope } from "@/lib/adapters/research-reply";
import { webState } from "@/lib/autonomy/state";
import { createHash } from "node:crypto";
import { scheduled } from "@/lib/care/dialog";
import { activityReview } from "@/lib/agent/feedback";
import { read } from "@/lib/store";
import { config } from "@/lib/config";
import { canScheduleFromWeb } from "@/lib/personal/tasks";
import { spentTodayUsd } from "@/lib/trust/approvals";
export const dynamic = "force-dynamic";
export async function GET() {
  const db = read();
  return Response.json(
    {
      webJob: webState(),
      webReminders: canScheduleFromWeb(db),
      webMedia:
        !!process.env.APP_TOKEN?.trim() &&
        !!process.env.OPENAI_API_KEY &&
        process.env.KUEBIKO_MEDIA === "1" &&
        process.env.FAMILY_OFFLINE !== "1",
      approvalId: db.approvals.find(
        (a) => a.status === "pending" && a.runId === db.runs.at(-1)?.id,
      )?.id,
      runs: db.runs
        .slice(-15)
        .reverse()
        .map(
          ({
            id,
            status,
            startedAt,
            summary,
            traceId,
            error,
            choreId,
            receipt,
            mode,
            modelUsd,
            steps,
            viewerUrl,
          }) => ({
            current:
              (db.runs.find((r) => r.id === id)?.scenario ?? 0) ===
              (db.scenarios.me ?? 0),
            id,
            status,
            startedAt,
            summary,
            error,
            choreId,
            receipt,
            mode,
            modelUsd,
            review:
              status === "succeeded" || status === "failed"
                ? activityReview({ id, traceId })
                : undefined,
            eventCount: steps.length,
            viewerUrl:
              status === "running" || status === "waiting_approval"
                ? viewerUrl
                : undefined,
            events: steps
              .filter(
                (s) => typeof s.output === "string" && s.tool !== "observe",
              )
              .map((s) => String(s.output)),
          }),
        ),
      family: db.families.me,
      appointments: scheduled(db),
      messages: db.messages
        .filter(
          (m) =>
            !m.privateKind &&
            m.channel !== "email" &&
            !(m.direction === "out" && m.text.startsWith("Contact inbox")),
        )
        .slice(-60)
        .map((message) => {
          const { id, channel, direction, at, mocked, failed } = message;
          const text = sourceEnvelope(message);
          return {
            id: createHash("sha256").update(id).digest("hex").slice(0, 24),
            channel,
            direction,
            at,
            text,
            ...(direction === "out" ? citationFields(text, id) : {}),
            mocked,
            failed,
          };
        }),
      limits: {
        single: config.trust.maxPerPaymentUsd,
        daily: config.trust.maxDailyUsd,
        spent: spentTodayUsd(),
      },
      photon:
        !config.photon.mock && !!(config.photon.spaceId || db.photonSpace),
      lessons: [...new Set(db.lessons.slice(-3).map((l) => l.text))],
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
