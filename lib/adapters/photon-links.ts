import { createHash } from "node:crypto";
import { safeWebUrl } from "../autonomy/urls";

type PhotonPart = { text: string; key: string };
// Three bounded reads can return two verified citations each.
export const maxResearchSources = 6;
const researchPrefix = "Web research · ";
const privateHost =
  /(?:^|\.)(?:notte\.cc|traceroot\.ai|cal\.com|docs\.google\.com|drive\.google\.com|forms\.gle|bit\.ly|t\.co|tinyurl\.com)$/i;
const privateRoute =
  /(?:^|[./_-])(?:api|watch|live|viewer|replay|activity|approvals?|approve|runs?|traces?|connect|sessions?|calendar|account|private|portal|login|sign[-_]?in|auth|access|reset|verify|invite|join|share|redirect|token|key|code|secret|payment|checkout|download)(?:[./_-]|$)/i;

// Syntactic screening only. Never resolve a host, follow a redirect or fetch
// preview metadata from the app. Keep even benign query strings inline.
function publicCitation(raw: string, appHost: string) {
  if (
    raw.length > 240 ||
    !/^https:\/\/[a-z0-9.-]+(?:\/[a-z0-9._~/-]*)?$/i.test(raw) ||
    /xn--|\/\.{1,2}(?:\/|$)|\.$|\.ics(?:\/|$)/i.test(raw) ||
    !safeWebUrl(raw)
  )
    return false;
  const { hostname, pathname } = new URL(raw);
  if (hostname === appHost || hostname.endsWith("." + appHost) || privateHost.test(hostname))
    return false;
  const address = hostname + pathname;
  return (
    !address.includes("//") &&
    !privateRoute.test(address) &&
    !/(?:^|[./_-])(?:[a-f0-9]{12,}|[a-z0-9]{22,}|\d{7,})(?:[./_-]|$)/i.test(address)
  );
}

// The research tools append verified sources as the final lines.
// For other replies the caller must explicitly authorize the exact URLs.
export function photonParts(
  text: string,
  key: string,
  appUrl: string,
  approved: readonly string[] = [],
): PhotonPart[] {
  const original = [{ text, key }];
  const research = text.startsWith(researchPrefix);
  if (!research && !approved.length) return original;
  const appHost = URL.parse(appUrl)?.hostname.replace(/\.$/, "");
  if (!appHost) return original;
  const lines = text.split("\n");
  const sources: string[] = [];
  while (lines.length && /^https:\/\//i.test(lines.at(-1)!)) {
    const url = lines.pop()!;
    if (
      sources.length >= (research ? maxResearchSources : 4) ||
      (!research && !approved.includes(url)) ||
      !publicCitation(url, appHost)
    )
      return original;
    sources.unshift(url);
  }
  const body = lines.join("\n");
  const prose = research ? body.slice(researchPrefix.length) : body;
  if (!sources.length || !prose.trim() || /https?:|www\./i.test(prose)) return original;

  // Keep the original reply ID on the answer. Derive short, stable retry keys
  // without embedding URLs or assuming space remains in Photon's 255-byte key.
  const digest = createHash("sha256").update(key).digest("hex");
  return [
    { text: body, key },
    ...[...new Set(sources)].map((text, i) => ({ text, key: "source-" + digest + "-" + (i + 1) })),
  ];
}

// Photon projects.sendMessage supports plain text here. A standalone URL
// lets Messages choose its presentation. No rich preview is guaranteed.
export async function sendPhotonParts<T>(
  text: string,
  key: string,
  appUrl: string,
  send: (part: PhotonPart) => Promise<T>,
  approved: readonly string[] = [],
): Promise<T> {
  const [answer, ...sources] = photonParts(text, key, appUrl, approved);
  const receipt = await send(answer);
  for (const source of sources) await send(source);
  return receipt;
}
