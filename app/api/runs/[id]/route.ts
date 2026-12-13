import { read } from "@/lib/store";
export async function GET(
  _: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  const db = read();
  const run = db.runs.find((r) => r.id === id);
  if (!run) return new Response(null, { status: 404 });
  const {
    status,
    summary,
    error,
    receipt,
    traceId,
    choreId,
    startedAt,
    endedAt,
  } = run;
  return Response.json({
    id,
    status,
    summary,
    error,
    receipt,
    traceId,
    choreId,
    startedAt,
    endedAt,
  });
}
