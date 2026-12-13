import { metric, think } from "../autonomy/model";
import type { Context } from "../autonomy/state";

import { sendArtifactPdf } from "../adapters/photon-artifact";
import {
  askForNotes,
  compileDocument,
  documentInput,
  documentInstructions,
  documentIssue,
  documentTool,
  type Material,
} from "./compose";
import { renderArtifact } from "./render";
import { saveArtifact } from "./storage";

export async function createDocument(
  text: string,
  ctx: Context,
  material: Material,
  session: string,
) {
  const issue = documentIssue(material);
  if (issue) return issue;
  if (ctx.by === "web" && !process.env.APP_TOKEN)
    return "Private downloads need a signed-in chat. I haven’t shared a file.";
  if (!process.env.OPENAI_API_KEY) return "I can’t prepare a PDF right now.";
  let doc;
  try {
    for (let pass = 0; pass < 2; pass++) {
      const instructions =
        documentInstructions +
        (pass
          ? " Your last selection could not be verified. Use only COMPLETE source sentences exactly as written, including punctuation. Use every section at most once."
          : "");
      const response = await think(
        instructions,
        documentInput(material),
        [documentTool],
        true,
      );
      await metric(
        "document_plan",
        {
          kind: material.kind,
          inputTokens: response.usage.input_tokens,
          outputTokens: response.usage.output_tokens,
        },
        session,
      );
      if (
        response.call?.name !== "create_document" ||
        response.args.mode === "ask"
      )
        return askForNotes(material);
      doc = compileDocument(material, response.args);
      if (doc) break;
    }
  } catch {
    return "I couldn’t organize those notes just now. I haven’t sent anything.";
  }
  if (!doc)
    return "I couldn’t match the summary to your notes. Which two or three points should I include?";
  let pdf;
  try {
    pdf = await renderArtifact(doc);
  } catch {
    return "I couldn’t fit that into a readable PDF. Which points should I keep?";
  }
  if (ctx.by === "web") {
    try {
      const id = saveArtifact(pdf, doc.kind);
      await metric(
        "document_result",
        { kind: doc.kind, outcome: "saved" },
        session,
      );
      return (
        (doc.kind === "brief"
          ? "Your meeting brief is ready."
          : "Your one-pager is ready.") +
        "\n/api/artifacts/" +
        id
      );
    } catch {
      return "I couldn’t save your PDF privately. I haven’t shared it.";
    }
  }
  const outcome = await sendArtifactPdf(text, ctx, pdf, doc.kind).catch(
    () => "unknown" as const,
  );
  await metric("document_result", { kind: doc.kind, outcome }, session);
  if (outcome === "accepted")
    return doc.kind === "brief"
      ? "I’ve sent your meeting brief as a PDF here."
      : "I’ve sent the one-pager as a PDF here.";
  if (outcome === "duplicate")
    return "I’ve already handled that PDF request. I won’t send another copy.";
  if (outcome === "unsupported")
    return "I couldn’t attach this PDF to our conversation. I haven’t sent it anywhere else.";
  return "I couldn’t confirm the PDF reached you. I won’t send it again automatically.";
}
