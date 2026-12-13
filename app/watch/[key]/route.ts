import fs from "node:fs";
import { read } from "@/lib/store";
import { previewPath } from "@/lib/agent/chrome";
export const dynamic = "force-dynamic";
const headers = {
  "cache-control": "private, no-store",
  "referrer-policy": "no-referrer",
  "x-robots-tag": "noindex",
};
const escape = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

// A high-entropy read-only link is useful on a different device. It has no
// approval controls, application session, family record, or other runs.
export async function GET(
  req: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const { key } = await params;
  const run = read().runs.find((r) => r.viewKey === key);
  if (
    !run ||
    Date.now() - Date.parse(run.endedAt || run.startedAt) > 30 * 60000
  )
    return new Response(
      "This view has expired. Ask Florence for the latest status.",
      { status: 410, headers },
    );
  const active = !run.endedAt;
  if (new URL(req.url).searchParams.has("image")) {
    if (active)
      try {
        return new Response(fs.readFileSync(previewPath(run.id)), {
          headers: { ...headers, "content-type": "image/jpeg" },
        });
      } catch {}
    return new Response(null, { status: 404, headers });
  }
  const list = run.steps
    .filter((s) => s.tool !== "observe" && typeof s.output === "string")
    .map((s) => "<li>" + escape(String(s.output)) + "</li>")
    .join("");
  const html = `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    ${active ? '<meta http-equiv="refresh" content="3">' : ""}
    <title>Florence · Activity</title><style>body{font:16px/1.5 system-ui;color:#203f36;max-width:480px;background:#f6f5ee;margin:20px auto;padding:12px}h1{font:32px Georgia}img{max-width:100%;border-radius:10px}li{margin-bottom:8px}</style>
    <h1>Florence · ${active ? "Live view" : "Activity"}</h1>
    <p>${escape(run.status.replaceAll("_", " "))} · Simulated payments only</p>
    ${active && run.mode === "chrome" ? '<img src="?image" alt="Latest masked browser view">' : ""}
    <ol>${list}</ol></html>`;
  return new Response(html, {
    headers: {
      ...headers,
      "content-type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'",
    },
  });
}
