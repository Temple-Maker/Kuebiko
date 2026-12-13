import { read } from "@/lib/store";

export const runtime = "nodejs";

export async function GET(_: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const db = read();
  const run = db.runs.find((r) => r.id === id);
  if (!run) return Response.json({ error: "not found" }, { status: 404 });
  const approval = db.approvals.find((a) => a.runId === id && a.status === "pending");
  return Response.json({ run, approval });
}
