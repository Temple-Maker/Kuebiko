import { publicLink } from "@/lib/personal/research";
import { photonParts } from "@/lib/adapters/photon-links";
import { webState } from "@/lib/autonomy/state";
import { createHash } from "node:crypto";
import { scheduled } from "@/lib/care/dialog";
import { activityReview } from "@/lib/agent/feedback";
import { read } from "@/lib/store";
import { config } from "@/lib/config";
import { spentTodayUsd } from "@/lib/trust/approvals";
const prefix = "Web research · ";

// publicLink already checks the original URL for credentials and nested
// destinations. Also exclude app-specific parameters, even when encoded.
function publicQuery(search: string) {
  try {
    for (let n = 0; n < 3 && /%[\da-f]{2}/i.test(search); n++)
      search = decodeURIComponent(search);
    const fields = search.normalize("NFKC").split(/[?&;]/);
    return fields.every((field) => {
      const key = field.split("=", 1)[0].replace(/[^a-z0-9]/gi, "");
      return (
        !/^(?:watch|viewer|live|replay|activity|approvals?|approve|runs?|traces?|calendar|portal|redirect|return|next)(?:id|url|link|key)?$/i.test(key) &&
        !/=[+ ]*\//.test(field)
      );
    });
  } catch {
    return false;
  }
}

function citationFields(text: string, id: string) {
  const split = /^source-[a-f0-9]{64}-[1-4]$/.test(id);
  if (split ? text.includes("\n") : !text.startsWith(prefix)) return {};
  const envelope = split ? prefix + "Reference\n" + text : text;
  const lines = envelope.split("\n");
  const links: string[] = [];
  while (lines.length > 1 && /^https:\/\//i.test(lines.at(-1)!)) {
    const original = lines.pop()!;
    if (links.length === 4 || original.length > 240 || !publicLink(original) ||
        !publicQuery(new URL(original).search)) return {};
    links.unshift(original);
  }
  if (!links.length) return {};

  // Screen the complete list with the same host, route and prose rules as
  // Photon. Only the screening copy drops queries. Keep every href verbatim.
  const bases = links.map((link) => link.split("?", 1)[0]);
  const screened = photonParts([...lines, ...bases].join("\n"), id, config.appUrl);
  if (screened.length === 1) return {};
  const researchLinks = [...new Set(links)];
  return {
    researchLinks,
    researchSources: researchLinks.filter((link) => !link.includes("?")),
  };
}
export const dynamic = "force-dynamic";
export async function GET() {
  const db = read();
  return Response.json(
    {
      webJob:webState(),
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
        .filter((m) => !m.privateKind && m.channel !== "email" && !(m.direction==="out" && m.text.startsWith("Contact inbox")))
        .slice(-60)
        .map(({ id, channel, direction, at, text, mocked, failed }) => ({
          id: createHash("sha256").update(id).digest("hex").slice(0, 24),
          channel,
          direction,
          at,
          text,
          ...(direction==="out"?citationFields(text,id):{}),
          mocked,
          failed,
        })),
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
