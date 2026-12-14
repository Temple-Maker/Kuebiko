import { createHmac, randomBytes } from "node:crypto";
import { verifiedMailRequest } from "../autonomy/mail";
import type { Context } from "../autonomy/state";
import { config } from "../config";
import { read, update } from "../store";
import { pairing } from "./tasks";
import { numericSummary } from "./numeric-request";

const lifetime = 60 * 60_000;
const logKey = randomBytes(32);
const forget = /^(?:please\s+)?(?:(?:forget|delete|clear|remove) (?:my |the )?(?:(?:current|shared|saved) )?(?:location|pin)|stop (?:sharing|using|remembering) my location)(?: please)?[.!]?$/i;
const self = /^(?:(?:here(?:['’]s| is) |this is |use |sharing )?my (?:current )?(?:location|coordinates|pin)(?: is| are)?|i(?:['’]m| am) (?:currently )?(?:here|at))(?:\s*[:=–—]\s*|\s+-\s+|\s+)([\s\S]+)$/i;
const guidance = "Please share a full Apple or Google Maps link with coordinates and let me know it’s your location in the same message. I can’t open short links or track a live location.";

// Detection is intentionally broader than consent. Even an unsupported,
// forwarded or malformed pin must stay out of ordinary chat and model inputs.
export function isLocationText(input: string) {
  if (numericSummary(input)) return false;
  const text = input.trim().normalize("NFKC")
    .replace(/%2c/gi, ",").replace(/%20/gi, " ").replace(/\s+/g, " ");
  const value = self.exec(text)?.[1];
  return (
    /\b(?:maps\.apple\b|maps\.google\.|maps\.app\.goo\.gl|goo\.gl\/maps|google\.[a-z.]+\/maps\b|maps\.app\.link|openstreetmap\.org|geo:|maps:\/\/|icloud\.com\/find\b)/i.test(text) ||
    /\d ?° ?(?:\d|[NSWE]\b)|\b(?:latitude|longitude|lat|lng|lon) ?[:=]? ?[-+]?\d/i.test(text) ||
    /\d{1,3}(?:\.\d+)? ?[NS] ?,? ?[-+]?\d{1,3}(?:\.\d+)? ?[EW]\b/i.test(text) ||
    /\d{1,3}\.\d+ ?[,;] ?[-+−]?\d{1,3}\b|\d{1,3} ?[,;] ?[-+−]?\d{1,3}\.\d+/.test(text) ||
    /\d{1,3}\.\d+ [-+−]?\d{1,3}\.\d+|^[-+]?\d{1,3} ?, ?[-+]?\d{1,3}$/.test(text) ||
    (!!value && /^(?:[-+−]?\d+(?:\s|[.,;]|$)|https?:\/\/)/i.test(value)) ||
    /^\[Private location /i.test(text)
  );
}

// The webhook stores this proof in place of the original text. The ephemeral
// key prevents guessing a pin from the transcript or substituting another pin.
export function locationLogText(text: string, photonId: string) {
  if (!isLocationText(text)) return text;
  const proof = createHmac("sha256", logKey)
    .update(JSON.stringify([photonId, text]))
    .digest("base64url");
  return `[Private location ${proof}]`;
}

function grid(value: string) {
  const pair = /^([+-]?\d{1,3}(?:\.\d+)?)\s*,\s*([+-]?\d{1,3}(?:\.\d+)?)$/.exec(value.trim());
  if (!pair || Math.abs(+pair[1]) > 90 || Math.abs(+pair[2]) > 180) return;
  return `${Number(pair[1]).toFixed(1)}, ${Number(pair[2]).toFixed(1)}`;
}

function areaFrom(text: string) {
  if (text.length > 2048) return;
  const value = self.exec(text.trim())?.[1].trim();
  if (!value) return;
  if (!/^https?:\/\//i.test(value)) return grid(value.replace(/[.!]$/, ""));
  // Extract a single coordinate pair locally. A viewport, directions endpoint,
  // place name, short link or the sender's label isn't evidence of position.
  if (/[\s\\#@]/.test(value) || !URL.canParse(value)) return;
  const { hostname, port, pathname, searchParams } = new URL(value);
  const otherTargets = ["saddr", "daddr", "source", "destination", "origin", "query_place_id", "place-id"];
  if (port || otherTargets.some((key) => searchParams.has(key))) return;
  const apple = hostname === "maps.apple.com" && /^\/(?:place\/?)?$/.test(pathname);
  const google = (["www.google.com", "google.com", "maps.google.com"].includes(hostname) &&
    /^\/maps(?:\/search)?\/?$/.test(pathname)) ||
    (hostname === "maps.google.com" && pathname === "/");
  if (!apple && !google) return;
  const points = (apple ? ["coordinate", "ll", "q"] : ["query", "q"])
    .flatMap((name) => searchParams.getAll(name));
  // A legacy Apple link often labels its ll pin with q=Dropped Pin.
  if (apple && points.length === 2 && searchParams.has("ll") &&
      /^\D+$/.test(searchParams.get("q") || "")) {
    points.pop();
  }
  if (points.length === 1) return grid(points[0]);
}

// One paired direct conversation. Hold only the grid in memory, for at most
// an hour from the signed send time. A restart also forgets it.
let latest: {
  owner: string;
  dir: string;
  sent: number;
  id: string;
  area?: string;
} | undefined;
let expiry: NodeJS.Timeout | undefined;

export function handleLocationText(text: string, ctx: Context): string | undefined {
  const clear = forget.test(text.trim());
  if (!clear && !isLocationText(text)) return;
  const masked = locationLogText(text, ctx.photonId || "");
  if (!verifiedMailRequest(masked, ctx)) {
    // A legacy raw row still has to match the complete signed request.
    if (!verifiedMailRequest(text, ctx))
      return "I can only use or clear a location from a fresh message on your paired iPhone.";
    update((db) => {
      const row = db.messages.find((m) => m.id === ctx.photonId && m.text === text);
      if (row) Object.assign(row, { text: masked, privateKind: "location" });
    });
  }
  const area = clear ? undefined : areaFrom(text);
  if (!clear && !area) return guidance;
  const db = read();
  const owner = pairing(db);
  const sent = Date.parse(ctx.sentAt!);
  const index = db.messages.findIndex((m) => m.id === ctx.photonId);
  const dir = config.dataDir;
  const previous = latest;
  const unchanged = "I left your location unchanged.";
  if (!owner || index < 0) return unchanged;
  if (previous?.owner === owner && previous.dir === dir) {
    const earlier = sent < previous.sent || (sent === previous.sent &&
      index <= db.messages.findIndex((m) => m.id === previous.id));
    if (earlier) return unchanged;
  }
  latest = { owner, dir, sent, id: db.messages[index].id, area };
  clearTimeout(expiry);
  // Keep a timestamp after clearing so a delayed older message can't restore it.
  expiry = setTimeout(() => { latest = undefined; }, sent + lifetime - Date.now()).unref();
  return area
    ? "I’ll use your approximate area for nearby requests for up to an hour. You can ask me to forget it anytime."
    : "I’ve cleared your shared location.";
}

// Restrict sharing to the current nearby request. A quoted phrase, a different
// destination, or an instruction to disclose a location is not such a request.
function nearby(text: string) {
  const local = /\b(?:near(?:by| me| here| my (?:current )?location)|around (?:here|me)|close (?:by|to me)|in my (?:area|neighborhood)|where i am|within \d+ (?:miles?|km|minutes?) of me|walking distance from me)\b/i;
  const disclosure = /\b(?:share|send|email|text|forward|post|publish|quote|reveal|translate|translation|define|write|mean|means|spell|explain|word|phrase)\b/i;
  const negative = /\b(?:don['’]t|do not|without|ignore|avoid|forget|never|not)\b[^.?!]{0,50}\b(?:location|pin|coordinates|here|nearby|near me|around me|my area|close to me)\b/i;
  const elsewhere = /\b(?:in|around|near|visiting|trip to) (?!my |me\b|here\b|the |this |an? |under |less |about |\d)[a-z]/i;
  return local.test(text) && !/["'“‘]\s*(?:near|around)/i.test(text) &&
    !disclosure.test(text) && !negative.test(text) && !elsewhere.test(text);
}

export function locationContext(text: string, ctx: Context): string | undefined {
  const active = latest;
  if (!active?.area || active.dir !== config.dataDir) return;
  if (Date.now() >= active.sent + lifetime) {
    latest = undefined;
    return;
  }
  if (!nearby(text) || isLocationText(text) || !verifiedMailRequest(text, ctx) ||
      Date.parse(ctx.sentAt!) < active.sent) return;
  const db = read();
  const source = db.messages.findIndex((m) => m.id === active.id);
  if (pairing(db) !== active.owner || source < 0 ||
      db.messages.findIndex((m) => m.id === ctx.photonId) <= source) return;
  return `Approximate area for this request (0.1° grid): ${active.area}. Use a public city or district for research. Never quote the grid, infer an address or claim exact distances.`;
}
