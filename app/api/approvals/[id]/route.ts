import { decide } from "@/lib/trust/approvals";

export const runtime = "nodejs";

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { approve } = await req.json();
  const a = decide(id, Boolean(approve), "web");
  return a ? Response.json(a) : Response.json({ error: "not found" }, { status: 404 });
}
