import { startRunInBackground } from "@/lib/runner";

export const runtime = "nodejs";

export async function POST(req: Request) {
  const { choreId } = await req.json();
  const run = await startRunInBackground(choreId);
  return Response.json(run);
}
