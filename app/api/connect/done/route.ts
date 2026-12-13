import { stopSession } from "@/lib/notte";
import { getChore } from "@/lib/agent/chores";
import { update, now } from "@/lib/store";

export const runtime = "nodejs";

// Stopping a persist=true session is what saves cookies + localStorage to the profile.
export async function POST(req: Request) {
  const { sessionId, choreId } = await req.json();
  const chore = getChore(choreId);
  await stopSession(sessionId);
  update((db) => {
    db.sites = db.sites.filter((s) => s.id !== chore.id);
    db.sites.push({ id: chore.id, userId: "me", name: chore.title, loginUrl: chore.loginUrl, connectedAt: now() });
  });
  return Response.json({ ok: true });
}
