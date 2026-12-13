import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Photon } from "@photon-ai/api";
import { z } from "zod";
import { config } from "../config";
import { matchesInbound, pairing } from "../personal/tasks";
import { read, type Message } from "../store";

const timeoutMs = 1500;
const ttl = 5 * 60_000;
const timestamp = z.iso.datetime({ offset: true });
const id = z.string().regex(/^[a-zA-Z0-9_-]{1,180}$/);

function eligible(row: Message) {
  if (
    row.reactionTo ||
    row.reactionSource ||
    row.providerId ||
    row.notification
  )
    return false;
  switch (row.privateKind) {
    case undefined:
      return !!row.text.trim();
    case "location":
      return /^\[Private location [a-zA-Z0-9_-]{43}\]$/.test(row.text);
    case "media":
      return row.text === "[Private attachment]";
    default:
      return false;
  }
}

// The signed webhook admits only a direct human iMessage. Recheck the saved
// origin and pairing here. Pairing commands themselves have no such origin.
function target(messageId: string) {
  const p = config.photon;
  if (
    process.env.KUEBIKO_READ_RECEIPTS === "0" ||
    process.env.FAMILY_OFFLINE === "1" ||
    p.mock ||
    !p.apiKey.trim() ||
    !p.webhookSecret.trim() ||
    !id.safeParse(messageId).success
  )
    return;
  const db = read();
  const pin = db.photonSpace,
    owner = pairing(db);
  if (
    !owner ||
    !pin?.personId ||
    !pin.senderId ||
    pin.personId === pin.senderId ||
    ![pin.spaceId, pin.personId, pin.senderId, p.projectId].every(
      (x) => id.safeParse(x).success,
    )
  )
    return;

  const row = db.messages.findLast(
    (m) => m.channel === "photon" && m.direction === "in",
  );
  const sentAt = row?.photonOrigin?.sentAt;
  if (
    !row ||
    row.id !== messageId ||
    !eligible(row) ||
    !sentAt ||
    !timestamp.safeParse(sentAt).success ||
    !timestamp.safeParse(row.at).success ||
    !matchesInbound(db, row.text, { by: "photon", photonId: messageId, sentAt })
  )
    return;
  const now = Date.now(),
    sent = Date.parse(sentAt),
    received = Date.parse(row.at);
  if (!(now - ttl < sent && sent <= received && received <= now)) return;
  // A delayed webhook can be the last local row but older than a message
  // already seen in this conversation.
  if (
    db.messages.some(
      (m) =>
        m.providerId === messageId ||
        (m.channel === "photon" &&
          m.direction === "in" &&
          m.photonOrigin?.spaceId === pin.spaceId &&
          Date.parse(m.photonOrigin.sentAt) > sent),
    )
  )
    return;
  return {
    owner,
    spaceId: pin.spaceId,
    actorId: pin.senderId,
    sentAt,
    received,
    text: row.text,
    kind: row.privateKind,
  };
}

/** Best effort. Photon marks the space, with no per-message read cursor.
 * The ID authorizes a single attempt, never a claim of device delivery. */
export async function markPhotonRead(messageId: string): Promise<void> {
  try {
    const initial = target(messageId);
    if (!initial) return;
    const { projectId, apiKey, webhookSecret } = config.photon;
    const { spaceId, actorId } = initial;
    const key =
      "read-" +
      createHash("sha256")
        .update(JSON.stringify([projectId, messageId]))
        .digest("hex");
    // An exclusive empty marker survives timeouts and concurrent webhooks
    // without adding a conversation row or waiting on the chat write lock.
    const dir = path.join(config.dataDir, "photon-reads");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(dir, key), "", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    const signal = AbortSignal.timeout(timeoutMs);
    const endpoint = `https://api.photon.codes/v1/projects/${projectId}/spaces/${spaceId}/read?actorId=${actorId}`;
    const { projects } = new Photon({
      headers: {
        Authorization: "Bearer " + apiKey,
        "Photon-Version": "2026-07-01",
      },
      timeoutMs,
      retry: false,
      telemetry: false,
      fetch: async (input, init) => {
        const req = new Request(input, init);
        const latest = target(messageId);
        if (
          signal.aborted ||
          req.method !== "POST" ||
          req.url !== endpoint ||
          req.body !== null ||
          config.photon.apiKey !== apiKey ||
          config.photon.webhookSecret !== webhookSecret ||
          latest?.owner !== initial.owner ||
          latest.sentAt !== initial.sentAt ||
          latest.received !== initial.received ||
          latest.kind !== initial.kind ||
          latest.text !== initial.text
        )
          throw Error("Read receipt stopped");
        return fetch(req, {
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
        });
      },
    });
    await projects.markSpaceRead(
      {
        path: { id: projectId, spaceId },
        query: { actorId },
        headers: { idempotencyKey: key },
      },
      { signal },
    );
  } catch {
    // A receipt must never interrupt the reply, log private data or retry.
  }
}
