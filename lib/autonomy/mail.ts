import { z } from "zod";
import { config } from "../config";
import { read } from "../store";
import { directedRequest, literal, unquote } from "../mailbox/directed";
import type { Context } from "./state";

const ttl = 5 * 60_000;
const subject = "A note from Florence";
const unclear =
  "Nothing sent. Specify one email address and the exact message in a single line.";
const denied =
  "I need a fresh, explicit email request from your paired phone. Nothing sent.";

// Only recordPhotonInbound writes this origin, after the signed webhook and
// direct human conversation checks. A tool proposal is never authorization.
export function verifiedMailRequest(
  text: string,
  { by, sentAt, photonId }: Context,
) {
  const p = config.photon;
  if (
    by !== "photon" ||
    !photonId ||
    !sentAt ||
    p.mock ||
    !p.apiKey ||
    !p.webhookSecret ||
    !p.projectId ||
    !z.iso.datetime({ offset: true }).safeParse(sentAt).success
  )
    return false;
  const now = Date.now();
  const sent = Date.parse(sentAt);
  if (!(sent <= now && now - sent < ttl)) return false;
  const { photonSpace: pin, messages } = read();
  const line = process.env.PHOTON_SENDER_ID;
  if (
    !pin?.personId ||
    !pin.senderId ||
    !pin.spaceId ||
    (p.spaceId && p.spaceId !== pin.spaceId) ||
    (line && line !== pin.senderId)
  )
    return false;
  const matches = messages.filter((m) => m.id === photonId);
  if (matches.length !== 1) return false;
  const msg = matches[0];
  const origin = msg.photonOrigin;
  const received = Date.parse(msg.at);
  return (
    msg.channel === "photon" &&
    msg.direction === "in" &&
    !msg.mocked &&
    !msg.failed &&
    msg.text === text &&
    received >= sent &&
    received <= now &&
    origin?.sentAt === sentAt &&
    origin.personId === pin.personId &&
    origin.senderId === pin.senderId &&
    origin.spaceId === pin.spaceId &&
    origin.projectId === p.projectId
  );
}

export async function sendDirectedMail(
  text: string,
  context: Context,
  to: string,
  body: string,
): Promise<string> {
  if (process.env.KUEBIKO_DIRECT_EMAIL !== "1")
    return "Direct email is off. Nothing sent.";
  try {
    if (!context.photonId || !verifiedMailRequest(text, context)) return denied;
    if (!directedRequest(text, to, body)) return unclear;
    // Direct requests use the same five-minute signed review as saved contacts.
    const { prepareDraftEmail } = await import("../personal/contacts");
    return prepareDraftEmail(text, context, to, subject, body, "direct");
  } catch {
    return "I couldn’t verify this email request safely. Nothing sent.";
  }
}

export async function handleDirectMail(
  text: string,
  context: Context,
): Promise<string | undefined> {
  const parts = literal(text);
  if (!parts) {
    if (
      /^(?:send email to [^ ]+@[^ ]+ saying\b|email [^ ]+@[^ ]+:)/i.test(text)
    )
      return unclear;
    return;
  }
  const body = unquote(parts[2]);
  if (!body) return unclear;
  return sendDirectedMail(text, context, parts[1], body);
}
