import { ensureProfile, startLoginSession, viewerAspectRatio } from "@/lib/notte";
import { getChore } from "@/lib/agent/chores";

export const runtime = "nodejs";

// Start a login session on the user's profile. The human logs in through the embedded viewer.
export async function POST(req: Request) {
  const { choreId } = await req.json();
  const chore = getChore(choreId);
  const profileId = await ensureProfile();
  const s = await startLoginSession(profileId, chore.loginUrl);
  return Response.json({ ...s, profileId, aspectRatio: viewerAspectRatio() });
}
