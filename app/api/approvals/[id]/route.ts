import { decide } from "@/lib/trust/approvals";

export const runtime = "nodejs";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { approve } = await req.json();
  if (typeof approve!=="boolean"||!req.headers.get("content-type")?.startsWith("application/json")) return new Response(null,{status:400});
  const a = decide(id, approve, "web");
  return a ? Response.json(a) : Response.json({ error: "not found" }, { status: 404 });
}
