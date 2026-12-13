import { createHash } from "node:crypto";
import { z } from "zod";
import { config } from "../config";
import { read, update, type DB } from "../store";
import { proactiveCandidates } from "./followups";
import { proactiveSettings } from "./profile";
import { matchesInbound, pairing } from "./tasks";

type Context = { by: string; sentAt?: string; photonId?: string };
type Nudge = {
  key: string;
  at: number;
  state: "unconfirmed" | "accepted" | "dismissed";
  dismissedAt?: number;
};
type Ledger = DB & {
  nudges?: { owner: string; entries: Nudge[]; dismissals: string[] };
};

const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const zone = "America/Los_Angeles";
const day = new Intl.DateTimeFormat("en-US", { timeZone: zone });
const hour = new Intl.DateTimeFormat("en-US", {
  timeZone: zone,
  hourCycle: "h23",
  hour: "numeric",
});

// Suggestions have no recipient of their own. Never transfer a previously
// bound personal ledger to a different phone, person, line or project.
function ownerOf(db: Ledger) {
  const { mock, apiKey, webhookSecret } = config.photon;
  if (mock !== false || !apiKey || !webhookSecret) return;
  const owner = pairing(db);
  if (db.nudges !== undefined && db.nudges.owner !== owner) return;
  return owner;
}

function allowed(entries: Nudge[], now: number) {
  const { enabled, quietStart, quietEnd, snoozeUntil } = proactiveSettings();
  if (
    enabled !== true ||
    !Number.isFinite(snoozeUntil) ||
    now < snoozeUntil ||
    ![quietStart, quietEnd].every(
      (n) => Number.isInteger(n) && n >= 0 && n < 24,
    )
  )
    return false;

  const local = Number(hour.format(now));
  if (
    quietStart <= quietEnd
      ? local >= quietStart && local < quietEnd
      : local >= quietStart || local < quietEnd
  )
    return false;

  // Count attempts even when delivery was ambiguous. Use elapsed time for
  // spacing across DST and midnight, and Pacific dates for the daily limit.
  const today = day.format(now);
  let attempts = 0;
  for (const entry of entries) {
    if (entry.state === "dismissed") continue;
    if (now - entry.at < 2 * 60 * 60_000) return false;
    if (day.format(entry.at) === today && ++attempts >= 2) return false;
  }
  return true;
}

function candidates(now: number) {
  return proactiveCandidates()
    .filter(
      (c) =>
        c.key.trim() &&
        c.body.trim() &&
        Number.isFinite(c.due) &&
        Number.isFinite(c.expires) &&
        c.due < c.expires &&
        now < c.expires,
    )
    .map(({ key, due, body }) => ({ key: digest(key), due, body }))
    .sort((a, b) => a.due - b.due);
}

function next(db: Ledger, now: number) {
  const entries = db.nudges?.entries ?? [];
  if (!allowed(entries, now)) return;
  const known = new Set(entries.map((n) => n.key));
  return candidates(now).find((c) => c.due <= now && !known.has(c.key));
}

export async function dispatchDueNudges(
  send: (body: string, id: string) => Promise<boolean>,
  nowMs?: number,
): Promise<number> {
  try {
    const snapshot: Ledger = read();
    const owner = ownerOf(snapshot);
    const now = nowMs ?? Date.now();
    if (!owner || !Number.isFinite(now) || !next(snapshot, now)) return 0;
    const claim = update((db: Ledger) => {
      if (owner !== ownerOf(db)) return;
      // Both producers are synchronous readers. Check freshness, preferences
      // and rate limits again while holding the existing host-wide lock.
      const at = nowMs ?? Date.now();
      const candidate = next(db, at);
      if (!candidate) return;
      const ledger = (db.nudges ??= { owner, entries: [], dismissals: [] });
      ledger.entries.push({ key: candidate.key, at, state: "unconfirmed" });
      return candidate;
    });
    if (!claim) return 0;
    // The write above is durable before I/O. Neither a crash nor a missing
    // provider acknowledgement can cause the same key to be attempted again.
    try {
      if ((await send(claim.body, "nudge_" + claim.key)) !== true) return 0;
    } catch {
      return 0;
    }
    return update((db: Ledger) => {
      if (owner !== ownerOf(db)) return 0;
      const entry = db.nudges?.entries.find((n) => n.key === claim.key);
      if (entry?.state !== "unconfirmed") return 0;
      entry.state = "accepted";
      return 1;
    });
  } catch {
    throw Error("Could not check follow-ups.");
  }
}

function isNudgeDismissal(text: string) {
  // Keep the original shortcut, but never extend "reminder" to the new
  // phrases. Numbered and named reminders belong to the task list.
  const raw = text.trim();
  if (/^(?:please +)?dismiss +(reminder|follow[ -]?up)[.!]?$/i.test(raw))
    return true;
  if (text.length > 500 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(text)) return false;
  const phrase = raw
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/[‐‑]/g, "-")
    .replace(/ +/g, " ")
    .replace(/[.!?]$/, "")
    .replace(/,? (?:please|thanks|thank you)$/, "");

  // Match one complete request. Only the original text goes into the
  // signed-message check below, never this normalized copy.
  const request =
    /^(?:please )?(?:(?:could|can|would|will) you (?:please )?|you can )?(dismiss|clear) (.+)$/.exec(
      phrase,
    );
  if (
    request?.[1] === "dismiss" &&
    /^(?:that|this|the) (?:(?:last|latest) )?check[ -]?in$/.test(request[2])
  )
    return true;
  if (!request && raw.endsWith("?")) return false;
  const target =
    request?.[2] ??
    /^i(?:'m| am) (?:all set|done) with (.+)$/.exec(phrase)?.[1] ??
    /^i (?:don't|do not) need (.+) any ?more$/.exec(phrase)?.[1] ??
    /^i no longer need (.+)$/.exec(phrase)?.[1];
  return (
    !!target &&
    /^(?:that|this|the) (?:(?:last|latest) )?(?:follow[ -]?up|nudge)$/.test(
      target,
    )
  );
}

export function handleNudgeText(
  text: string,
  context: Context,
): string | undefined {
  if (!isNudgeDismissal(text)) return;
  const denied = "I couldn’t verify that request. No follow-ups were changed.";
  if (context.by !== "web" && context.by !== "photon") return denied;
  try {
    return update((db: Ledger) => {
      const now = Date.now();
      const owner = ownerOf(db);
      if (!owner) return denied;
      const { sentAt, photonId } = context;
      const sent = context.by === "photon" ? Date.parse(sentAt ?? "") : now;
      if (
        context.by === "photon" &&
        (!sentAt ||
          !z.iso.datetime({ offset: true }).safeParse(sentAt).success ||
          !Number.isFinite(sent) ||
          sent > now + 5_000 ||
          now - sent >= 5 * 60_000 ||
          !matchesInbound(db, text, context))
      )
        return denied;
      const ledger = (db.nudges ??= { owner, entries: [], dismissals: [] });
      if (context.by === "photon" && photonId) {
        const source = digest(photonId);
        if (ledger.dismissals.includes(source))
          return "I already handled that dismissal.";
        ledger.dismissals.push(source);
      }
      // A reply still refers to the latest notification after its source
      // expires. Never walk backwards or on to an unrelated appointment.
      const requested = Math.min(now, sent);
      const latest = ledger.entries.findLast(
        (entry) => entry.state !== "dismissed",
      );
      if (latest) {
        if (requested < latest.at) return denied;
        if (latest.dismissedAt !== undefined)
          return "I already dismissed that follow-up.";
        latest.dismissedAt = now; // still counts towards the delivery limits
        return "I dismissed that follow-up. Reminders you set are unchanged.";
      }
      // Before the first delivery, allow a single unambiguous follow-up
      // that was already due when the user sent the message.
      const known = new Set(ledger.entries.map((n) => n.key));
      const pending = candidates(now).filter(
        (c) => c.due <= requested && !known.has(c.key),
      );
      if (pending.length !== 1)
        return "I couldn’t match a single follow-up. Nothing changed.";
      ledger.entries.push({ key: pending[0].key, at: now, state: "dismissed" });
      return "I dismissed the pending follow-up. Reminders you set are unchanged.";
    });
  } catch {
    return "I couldn’t check your follow-ups. Please try again.";
  }
}
