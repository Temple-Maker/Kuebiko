import { ApiError, Photon } from "@photon-ai/api";
import { config } from "../config";
import blossom from "./blossom.json";

type Target = { spaceId: string; senderId: string; personId: string; line: string };
type Outcome = "accepted" | "unsupported" | "unknown";
const filename = "Florence.vcf";
const mime = "text/vcard";
const validLine = (s: string) => typeof s === "string" && /^\+1[2-9]\d{9}$/.test(s);
const validId = (s: string) => typeof s === "string" && /^[a-zA-Z0-9_-]{1,180}$/.test(s);

// Only the assigned agent line varies. All fields are ASCII, so folding at
// 72 characters also respects the 75-octet limit with the continuation space.
export function florenceCard(line: string): Buffer {
  if (!validLine(line)) throw Error("Invalid contact line");
  const photo = blossom.jpeg;
  if (photo.length > 128_000 || !/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(photo))
    throw Error("Invalid contact image");
  const fields = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    "N:;Florence;;;",
    "FN:Florence",
    "TITLE:Personal assistant",
    "TEL;TYPE=CELL,PREF:" + line,
    "PHOTO;ENCODING=b;TYPE=JPEG:" + photo,
    "END:VCARD",
  ];
  return Buffer.from(
    fields.map((s) => s.replace(/(.{72})(?=.)/g, "$1\r\n ")).join("\r\n") + "\r\n",
  );
}

// Only an explicit rejection of the content is safe to replace. In
// particular, 422 may mean the same key already has a different result.
function rejected(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.attempts !== 1) return false;
  if (error.status === 413 || error.status === 415) return true;
  const body = error.body;
  if (!body || typeof body !== "object" || !("code" in body)) return false;
  if (error.status === 400) return body.code === "INVALID_ATTACHMENT_REQUEST";
  return (
    error.status === 422 &&
    (body.code === "UNSUPPORTED_CONTENT" ||
      body.code === "INVALID_CONTENT" ||
      body.code === "VALIDATION_FAILED")
  );
}

// The caller owns the durable claim and verifies the signed assignment.
// A new customer may use a different sender and space from the owner.
async function send(
  target: Target,
  key: string,
  ready: () => boolean,
  text?: string,
): Promise<Outcome> {
  const { spaceId, senderId, personId, line } = target;
  const { apiKey, projectId, webhookSecret } = config.photon;
  const signal = AbortSignal.timeout(12_000);
  const current = () =>
    !signal.aborted &&
    !config.photon.mock &&
    config.photon.projectId === projectId &&
    config.photon.apiKey === apiKey &&
    config.photon.webhookSecret === webhookSecret &&
    target.spaceId === spaceId &&
    target.senderId === senderId &&
    target.personId === personId &&
    target.line === line &&
    ready() === true;
  try {
    if (
      !apiKey ||
      !webhookSecret ||
      ![key, spaceId, senderId, personId, projectId].every(validId) ||
      !validLine(line) ||
      personId === senderId ||
      !current()
    )
      return "unknown";
    const root = "https://api.photon.codes/v1/projects/" + projectId;
    const { projects } = new Photon({
      headers: { Authorization: "Bearer " + apiKey, "Photon-Version": "2026-07-01" },
      retry: false,
      telemetry: false,
      strictResponseValidation: true,
      timeoutMs: 8000,
      // The SDK hashes the file asynchronously. Recheck the claim after
      // encoding, at the network boundary for both upload and send.
      fetch: async (input, init) => {
        const req = new Request(input, init);
        if (
          req.method !== "POST" ||
          ![root + "/attachments", root + "/messages"].includes(req.url) ||
          !current()
        )
          throw Error("Contact request stopped");
        return fetch(req, { redirect: "error", cache: "no-store", credentials: "omit" });
      },
    });
    const path = { id: projectId };
    let content;
    if (text === undefined) {
      const file = new File([new Uint8Array(florenceCard(line))], filename, { type: mime });
      const attachment = await projects.uploadAttachment(
        {
          path,
          headers: { idempotencyKey: "upload-" + key },
          body: file,
        },
        { signal },
      );
      if (
        !validId(attachment.id) ||
        attachment.projectId !== projectId ||
        attachment.contentType !== mime ||
        attachment.sizeBytes !== file.size ||
        (attachment.filename !== undefined && attachment.filename !== filename) ||
        !current()
      )
        return "unknown";
      content = { type: "attachment" as const, attachmentId: attachment.id };
    } else {
      content = { type: "text" as const, format: "plain", text };
    }
    // A standalone file is supported on shared lines. The native profile
    // operation requires a dedicated line and cannot be used here.
    const sent = await projects.sendMessage(
      {
        path,
        headers: { idempotencyKey: key },
        body: { senderId, spaceId, content },
      },
      { signal },
    );
    if (
      sent.platform !== "imessage" ||
      sent.projectId !== projectId ||
      !validId(sent.id) ||
      sent.deletedAt !== null ||
      sent.parentMessageId != null ||
      !["accepted", "dispatched", "delivered"].includes(sent.status)
    )
      return "unknown";
    const { space, sentBy, addressedTo } = sent;
    if (
      space.platform !== "imessage" ||
      space.kind !== "direct" ||
      space.id !== spaceId ||
      space.projectId !== projectId ||
      space.participantIds.length !== 2 ||
      !space.participantIds.includes(personId) ||
      !space.participantIds.includes(senderId) ||
      sentBy.platform !== "imessage" ||
      sentBy.kind !== "agent" ||
      sentBy.id !== senderId ||
      sentBy.handle !== line ||
      sentBy.projectId !== projectId ||
      (addressedTo &&
        (addressedTo.platform !== "imessage" ||
          addressedTo.kind !== "human" ||
          addressedTo.id !== personId ||
          addressedTo.projectId !== projectId))
    )
      return "unknown";
    const matches =
      content.type === "attachment"
        ? sent.content.type === "attachment" && sent.content.attachmentId === content.attachmentId
        : sent.content.type === "text" &&
          sent.content.format === "plain" &&
          sent.content.text === text;
    return matches && current() ? "accepted" : "unknown";
  } catch (error) {
    // Never expose SDK errors, which can include request or response data.
    return !signal.aborted && rejected(error) ? "unsupported" : "unknown";
  }
}

export function sendContactCard(
  target: Target,
  key: string,
  ready: () => boolean,
): Promise<Outcome> {
  return send(target, key, ready);
}

export async function sendIntroduction(
  target: Target,
  key: string,
  text: string,
  ready: () => boolean,
): Promise<Outcome> {
  if (typeof text !== "string" || !text.trim() || text.length > 1024 || text.includes("\0"))
    return "unknown";
  return send(target, key, ready, text);
}
