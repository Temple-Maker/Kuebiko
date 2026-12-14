import { isLocationText } from "@/lib/personal/location";
import { handleInboundText } from "@/lib/inbound";
import { id, now, update } from "@/lib/store";
import { NextRequest } from "next/server";
import { webRemindersEnabled } from "@/lib/personal/capabilities";
export async function POST(req: Request) {
  if (!req.headers.get("content-type")?.startsWith("application/json"))
    return new Response(null, { status: 415 });
  const { text, approvalId, webMailId, webReviewId } =
    (await req.json().catch(() => null)) ?? {};
  if (typeof text !== "string" || !text.trim() || text.length > 7500)
    return new Response(null, { status: 400 });
  if (isLocationText(text)) {
    const reply =
      "For privacy, share your current location only through your paired phone.";
    record("out", reply);
    return Response.json({ reply });
  }
  function record(direction: "in" | "out", body: string) {
    const messageId = id("web");
    update((db) =>
      db.messages.push({
        id: messageId,
        at: now(),
        channel: "console",
        direction,
        text: body,
      }),
    );
    return messageId;
  }
  const authenticated =
    webRemindersEnabled() &&
    new NextRequest(req.url, { headers: req.headers }).cookies.get("app_token")
      ?.value === process.env.APP_TOKEN;
  const inboundId = record("in", text.trim());
  const reply = await handleInboundText(text.trim(), "web", {
    approvalId: approvalId || "unbound",
    webReminderId: authenticated ? inboundId : undefined,
    webMailId: typeof webMailId === "string" ? webMailId : "unbound",
    webReviewId: typeof webReviewId === "string" ? webReviewId : undefined,
  });
  record("out", reply);
  return Response.json({ reply });
}
