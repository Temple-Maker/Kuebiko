import { createHash } from "node:crypto";
import { Photon } from "@photon-ai/api";
import { verifiedMailRequest } from "../autonomy/mail";
import type { Context } from "../autonomy/state";
import { config } from "../config";
import { pairing } from "../personal/tasks";
import { now, read, update, type DB } from "../store";

type Outcome = "accepted" | "unknown" | "unsupported" | "duplicate";
const isId = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_-]{1,180}$/.test(value);
const mime = "application/pdf";
const marker = "[Private PDF]";
const enabled = () =>
  process.env.KUEBIKO_ARTIFACTS === "1" && process.env.FAMILY_OFFLINE !== "1";

// Only the original signed, paired text is an eligible parent. A media
// transcript, a native reaction or a planner's rewritten request is not.
function destination(db: DB, text: string, ctx: Context) {
  const pin = db.photonSpace;
  const last = db.messages.findLast(
    (m) => m.channel === "photon" && m.direction === "in",
  );
  const owner = pairing(db);
  if (
    !enabled() ||
    !owner ||
    !pin?.personId ||
    !pin.senderId ||
    pin.personId === pin.senderId ||
    ![pin.personId, pin.senderId, pin.spaceId, config.photon.projectId].every(
      isId,
    ) ||
    !last ||
    last.id !== ctx.photonId ||
    last.privateKind ||
    last.reactionTo ||
    db.messages.some((m) => m.providerId === last.id) ||
    !verifiedMailRequest(text, ctx)
  )
    return;
  return {
    owner,
    spaceId: pin.spaceId,
    senderId: pin.senderId,
    personId: pin.personId,
  };
}

function pending(db: DB, key: string, parent: string) {
  const rows = db.messages.filter(
    (m) =>
      m.id === key || (m.privateKind === "artifact" && m.replyTo === parent),
  );
  const row = rows[0];
  if (
    rows.length === 1 &&
    row.id === key &&
    row.channel === "photon" &&
    row.direction === "out" &&
    row.privateKind === "artifact" &&
    row.replyTo === parent &&
    row.text === marker &&
    !row.failed &&
    row.mocked === false &&
    row.providerId === undefined
  )
    return row;
}

/** Send one in-memory attachment. Acceptance is not a delivery receipt. */
export async function sendArtifactPdf(
  text: string,
  ctx: Context,
  bytes: Uint8Array,
  kind: "brief" | "onepager",
): Promise<Outcome> {
  const parent = ctx.photonId;
  if (
    !enabled() ||
    !isId(parent) ||
    !text.trim() ||
    (kind !== "brief" && kind !== "onepager") ||
    !(bytes instanceof Uint8Array) ||
    bytes.byteLength > 2 * 1024 * 1024
  )
    return "unsupported";
  const data = Buffer.from(bytes);
  if (
    !/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(data.toString("latin1", 0, 10)) ||
    !/%%EOF[\t \r\n]*$/.test(data.subarray(-1024).toString("latin1"))
  )
    return "unsupported";
  const request = { ...ctx };
  const { projectId, apiKey, webhookSecret } = config.photon;
  // Key by the inbound message, not the bytes or requested layout. Even
  // competing renders of the same request get at most one upload and send.
  const digest = createHash("sha256")
    .update(JSON.stringify([projectId, parent]))
    .digest("hex");
  const key = "artifact-" + digest;
  try {
    if (!verifiedMailRequest(text, request)) return "unsupported";
    const target = update((db) => {
      const pin = destination(db, text, request);
      if (!pin) return "unsupported" as const;
      if (
        db.messages.some(
          (m) =>
            m.id === key ||
            (m.privateKind === "artifact" && m.replyTo === parent),
        )
      )
        return "duplicate" as const;
      // A crash or timeout leaves the claim intact, without an accepted ID.
      db.messages.push({
        id: key,
        privateKind: "artifact",
        replyTo: parent,
        channel: "photon",
        direction: "out",
        mocked: false,
        at: now(),
        text: marker,
      });
      return pin;
    });
    if (typeof target === "string") return target;
    const signal = AbortSignal.timeout(12_000);
    const ready = () => {
      const db = read();
      return (
        !signal.aborted &&
        config.photon.apiKey === apiKey &&
        config.photon.webhookSecret === webhookSecret &&
        destination(db, text, request)?.owner === target.owner &&
        !!pending(db, key, parent)
      );
    };
    const root = `https://api.photon.codes/v1/projects/${projectId}`;
    const { projects } = new Photon({
      headers: {
        Authorization: "Bearer " + apiKey,
        "Photon-Version": "2026-07-01",
      },
      retry: false,
      telemetry: false,
      strictResponseValidation: true,
      timeoutMs: 8000,
      // The SDK hashes and encodes the bytes asynchronously. Recheck the
      // claim and pairing at the actual network boundary for both requests.
      fetch: async (input, init) => {
        const req = new Request(input, init);
        if (
          req.method !== "POST" ||
          ![root + "/attachments", root + "/messages"].includes(req.url) ||
          !ready()
        )
          throw Error("Artifact request stopped");
        return fetch(req, {
          redirect: "error",
          cache: "no-store",
          credentials: "omit",
        });
      },
    });
    const filename = kind === "brief" ? "brief.pdf" : "onepager.pdf";
    const path = { id: projectId };
    const attachment = await projects.uploadAttachment(
      {
        path,
        headers: { idempotencyKey: "artifact-upload-" + digest },
        body: new File([data], filename, { type: mime }),
      },
      { signal },
    );
    if (
      !isId(attachment.id) ||
      attachment.projectId !== projectId ||
      attachment.contentType !== mime ||
      attachment.sizeBytes !== data.length ||
      (attachment.filename !== undefined && attachment.filename !== filename) ||
      !ready()
    )
      return "unknown";
    // Keep the signed parent in our local claim. The paired iMessage
    // endpoint rejected a threaded PDF with HTTP 422, so send the file
    // once as a standalone attachment in the same verified direct space.
    const sent = await projects.sendMessage(
      {
        path,
        headers: { idempotencyKey: key },
        body: {
          senderId: target.senderId,
          spaceId: target.spaceId,
          content: { type: "attachment", attachmentId: attachment.id },
        },
      },
      { signal },
    );
    if (sent.platform !== "imessage") return "unknown";
    const { space, sentBy, content } = sent;
    if (
      !isId(sent.id) ||
      sent.projectId !== projectId ||
      !["dispatched", "accepted", "delivered"].includes(sent.status) ||
      sent.deletedAt !== null ||
      sent.parentMessageId != null ||
      space.platform !== "imessage" ||
      space.id !== target.spaceId ||
      space.kind !== "direct" ||
      space.projectId !== projectId ||
      space.participantIds.length !== 2 ||
      !space.participantIds.includes(target.personId) ||
      !space.participantIds.includes(target.senderId) ||
      sentBy.platform !== "imessage" ||
      sentBy.kind !== "agent" ||
      sentBy.id !== target.senderId ||
      sentBy.projectId !== projectId ||
      (sent.addressedTo &&
        (sent.addressedTo.platform !== "imessage" ||
          sent.addressedTo.id !== target.personId ||
          sent.addressedTo.kind !== "human" ||
          sent.addressedTo.projectId !== projectId)) ||
      content.type !== "attachment" ||
      content.attachmentId !== attachment.id
    )
      return "unknown";
    return update((db) => {
      const row = pending(db, key, parent);
      if (
        !row ||
        db.messages.some((m) => m.id === sent.id || m.providerId === sent.id)
      )
        return "unknown";
      row.providerId = sent.id;
      return pairing(db) === target.owner ? "accepted" : "unknown";
    });
  } catch {
    // Never log SDK errors, retry a mutation or fall back to a public URL.
    return "unknown";
  }
}
