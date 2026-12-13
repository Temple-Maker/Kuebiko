import { isLocationText } from "@/lib/personal/location";
import { handleInboundText } from "@/lib/inbound";
import { id, now, update } from "@/lib/store";
export async function POST(req: Request) {
  if (!req.headers.get("content-type")?.startsWith("application/json"))
    return new Response(null, { status: 415 });
  const { text, approvalId } = await req.json();
  if (typeof text !== "string" || !text.trim() || text.length > 7500)
    return new Response(null, { status: 400 });
  if (isLocationText(text)) {
    const reply =
      "For privacy, share your current location only through your paired phone.";
    record("out", reply);
    return Response.json({ reply });
  }
  function record(direction: "in" | "out", body: string) {
    update((db) =>
      db.messages.push({
        id: id("web"),
        at: now(),
        channel: "console",
        direction,
        text: body,
      }),
    );
  }
  record("in", text.trim());
  const reply = await handleInboundText(text.trim(), "web", {
    approvalId: approvalId || "unbound",
  });
  record("out", reply);
  return Response.json({ reply });
}
