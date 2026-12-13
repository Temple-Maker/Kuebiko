import { startRunInBackground } from "@/lib/runner";
import { therapy } from "@/lib/accounts";
export async function POST(req: Request) {
  if (!req.headers.get("content-type")?.startsWith("application/json"))
    return new Response(null, { status: 415 });
  const { choreId } = await req.json();
  if (!therapy(choreId)) return new Response(null, { status: 400 });
  try {
    const { id, status } = await startRunInBackground(choreId);
    return Response.json({ id, status });
  } catch {
    return new Response(null, { status: 409 });
  }
}
