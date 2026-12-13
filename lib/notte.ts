// Everything Notte: one profile per user, a login session the human drives, agent sessions that reuse it.
// Docs: https://docs.notte.cc/features/sessions/browser-profiles · https://docs.notte.cc/features/sessions/embed-iframe
import { NotteClient } from "notte-sdk";
import { config } from "./config";
import { getOrCreateUser, update } from "./store";

let client: NotteClient | undefined;
export function notte(): NotteClient {
  if (process.env.NOTTE_PAUSED === "1")
    throw Error("Notte sessions are paused.");
  if (!config.notte.apiKey)
    throw new Error("Set NOTTE_API_KEY (https://console.notte.cc/apikeys).");
  return (client ??= new NotteClient({ apiKey: config.notte.apiKey }));
}

/** Viewer URL for an <iframe>: no Notte chrome, and the human can take over (works on mobile). */
export function embedUrl(viewerUrl: string): string {
  return `${viewerUrl}${viewerUrl.includes("?") ? "&" : "?"}mode=embed-minimal&interactive=1`;
}

/** CSS aspect-ratio for the iframe. Must match the session viewport or the stream letterboxes. */
export const viewerAspectRatio = () =>
  `${config.notte.viewport.width} / ${config.notte.viewport.height}`;

/**
 * One Notte profile per user. Profile names are not unique, so we store and reuse the id.
 * The saved session-config (viewport + optional sticky proxy location) applies to every session on the profile.
 */
export async function ensureProfile(userId = "me"): Promise<string> {
  const user = getOrCreateUser(userId);
  if (user.profileId) {
    try {
      await notte().profiles.get(user.profileId);
      return user.profileId;
    } catch {
      // Deleted on the Notte side: fall through and create a new one.
    }
  }
  const profile = await notte().profiles.create({
    name: `hackathon-${userId}`,
  });
  const proxies = config.notte.proxyCountry
    ? [
        {
          type: "notte" as const,
          country: config.notte.proxyCountry as never,
          ...(config.notte.proxyCity ? { city: config.notte.proxyCity } : {}),
        },
      ]
    : undefined;
  await notte().profiles.sessionConfigSet(profile.profile_id, {
    viewport_width: config.notte.viewport.width,
    viewport_height: config.notte.viewport.height,
    ...(proxies ? { proxies } : {}),
  });
  update((db) => {
    const u = db.users.find((x) => x.id === userId)!;
    u.profileId = profile.profile_id;
  });
  return profile.profile_id;
}

const base = () => ({
  viewport_width: config.notte.viewport.width,
  viewport_height: config.notte.viewport.height,
  solve_captchas: true,
});

/**
 * Login bootstrap: the human signs in through the embedded viewer.
 * persist=true saves cookies + localStorage to the profile when the session stops.
 * Longer idle timeout so people have time to find their password.
 */
export async function startLoginSession(profileId: string, url: string) {
  const s = await notte().sessions.start({
    ...base(),
    profile: { id: profileId, persist: true },
    idle_timeout_minutes: 15,
    max_duration_minutes: 30,
    tags: { purpose: "login" },
  });
  if (url) await notte().sessions.execute(s.session_id, { type: "goto", url });
  return { sessionId: s.session_id, viewerUrl: embedUrl(s.viewer_url ?? "") };
}

/** Agent run: same profile, read-only (persist=false), short timeouts. */
export async function startAgentSession(profileId: string) {
  const s = await notte().sessions.start({
    ...base(),
    profile: { id: profileId, persist: false },
    idle_timeout_minutes: 5,
    max_duration_minutes: 20,
    tags: { purpose: "agent" },
  });
  return { sessionId: s.session_id, viewerUrl: embedUrl(s.viewer_url ?? "") };
}

export async function stopSession(sessionId: string) {
  try {
    return await notte().sessions.stop(sessionId);
  } catch (e) {
    // Already closed (timeout, or stopped elsewhere) is fine.
    return { status: "closed", error: String(e) };
  }
}
