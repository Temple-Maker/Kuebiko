import { randomUUID, createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { extractDocument } from "../../../lib/personal/documents";
import { transcribeVoice } from "../../../lib/personal/voice";
import { discuss } from "../../../lib/adapters/photon-media";

// Private previews never enter the conversation, automation tools or disk store.
const MiB = 1024 * 1024;
const lifetime = 10 * 60_000;
const previews = new Map<
  string,
  { owner: string; text: string; until: number }
>();
let attempts: number[] = [];
function respond(body: object, status = 200) {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

export async function POST(req: NextRequest) {
  const token = process.env.APP_TOKEN;
  if (
    !token?.trim() ||
    req.cookies.get("app_token")?.value !== token ||
    req.headers.get("x-florence-media") !== "1"
  )
    return respond({}, 401);
  if (
    !process.env.OPENAI_API_KEY ||
    process.env.KUEBIKO_MEDIA !== "1" ||
    process.env.FAMILY_OFFLINE === "1"
  )
    return respond({ error: "Attachment reading is off." }, 403);
  const length = Number(req.headers.get("content-length"));
  if (
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > 8 * MiB + 8192 ||
    !req.headers.get("content-type")?.startsWith("multipart/form-data")
  )
    return respond({ error: "Choose one file up to 8 MB." }, 413);

  const owner = createHash("sha256").update(token).digest("hex");
  const failed = () =>
    respond(
      {
        error:
          "I couldn’t read that file. Try a smaller PDF, photo or short voice note.",
      },
      422,
    );
  try {
    const form = await req.formData();
    if (
      ["file", "question", "preview", "close"].some(
        (field) => form.getAll(field).length > 1,
      )
    )
      return respond(
        { error: "Choose one file and one question at a time." },
        400,
      );
    const id = form.get("preview");
    const question = form.get("question");
    const file = form.get("file");
    const now = Date.now();
    const preview = typeof id === "string" && previews.get(id);
    if (typeof id === "string") {
      if (!preview || preview.owner !== owner || preview.until <= now)
        return respond(
          { error: "This preview expired. Close it and open the file again." },
          410,
        );
      if (form.get("close") === "1") {
        previews.delete(id);
        return respond({});
      }
    }
    if (
      typeof question !== "string" ||
      question.length > 900 ||
      (preview ? file || !question.trim() : !(file instanceof File))
    )
      return respond({ error: "Choose a file or ask a short question." }, 400);
    attempts = attempts.filter((at) => now - at < 86400000);
    if (attempts.length >= 40)
      return respond(
        { error: "Web attachment limit reached. Try again tomorrow." },
        429,
      );
    attempts.push(now);
    let text = preview ? preview.text : "";
    let key = id;
    if (file instanceof File) {
      const voice = file.type.startsWith("audio/");
      if (!file.size || file.size > (voice ? 5 : 8) * MiB) return failed();
      const bytes = Buffer.from(await file.arrayBuffer());
      try {
        text =
          (await (voice ? transcribeVoice : extractDocument)(
            bytes,
            file.type,
          )) || "";
      } finally {
        bytes.fill(0);
      }
      if (!text) return failed();
      if (previews.size >= 8) previews.delete(previews.keys().next().value!);
      const uuid = randomUUID();
      key = uuid;
      previews.set(uuid, { owner, text, until: Date.now() + lifetime });
      setTimeout(() => previews.delete(uuid), lifetime).unref();
    }
    const answer = question.trim()
      ? (await discuss(question.trim(), text)) ||
        "I couldn’t answer that from the file. Try a specific question about its contents."
      : text;
    return respond({ preview: key, answer });
  } catch {
    return failed();
  }
}
