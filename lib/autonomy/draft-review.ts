import { z } from "zod";
import { prepareDraftEmail } from "../personal/contacts";
import {
  draftAddressAnswer,
  followsDraftAddressQuestion,
  missingDraftAddress,
  recentDraft,
  restartDraft,
} from "./draft-context";
import type { Context } from "./state";

// A request to use text Florence already wrote can prepare a preview only.
// Neither an address in history nor a model argument selects the recipient.
export function draftRecipient(text: string) {
  if (
    text.length > 700 ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(text) ||
    text.split("@").length !== 2
  )
    return;
  const address = /([^\s<>(),;:]+@[^\s<>(),;:]+?)[.!?]?$/u.exec(text)?.[1];
  if (
    !address ||
    !z.email().safeParse(address).success ||
    address.length > 254 ||
    address.split("@")[0].length > 64
  )
    return;
  const lead = text.slice(0, text.lastIndexOf(address));
  if (!/[\s:—–-]$/.test(lead)) return;
  const request = lead
    .trim()
    .replace(/ +/g, " ")
    .replace(
      /^(?:the |that )?(?:e-?mail|message|draft) (?:that )?you (?:just )?(?:drafted|wrote|composed)(?: above| earlier)?[-–—:,. ]+/i,
      "",
    )
    .replace(/^(?:(?:can|could|will|would) you )?(?:please )?/i, "");
  const destination =
    /^(?:send|e-?mail) (?:it|this|that|(?:(?:this|that|the|my) )?(?:(?:updated|revised|latest|last|final) )?(?:draft|e-?mail|message|version)) to(?: (.*))?$/i.exec(
      request,
    );
  if (!destination) return;
  if (!destination[1]) return { address };
  const named =
    /^([\p{L}][\p{L}'’-]{0,40}(?: [\p{L}][\p{L}'’-]{0,40}){0,2}?)(?: *(?:[-–—,:.]+ *)?(?:(?:his|her|their) (?:e-?mail(?: address)?|address) (?:is|was)|at|[-–—,:]))$/iu.exec(
      destination[1],
    );
  if (
    !named ||
    /\b(?:and|or|plus|with|also|copy|but|except|unless|if|then|later|not|cc|bcc|instead)\b/i.test(
      named[1],
    )
  )
    return;
  return { address, name: named[1] };
}

export function reviewRecentEmail(text: string, ctx: Context) {
  const normalized = text.normalize("NFKC");
  if (!normalized.includes("@")) return missingDraftAddress(text, ctx);
  if (!text.includes("@") || normalized.split("@").length !== 2)
    return restartDraft;
  const address = draftAddressAnswer(text);
  const recipient = address
    ? { address, name: undefined }
    : draftRecipient(text);
  if (!recipient) {
    if (followsDraftAddressQuestion(ctx)) return restartDraft;
    if (
      /(?:drafted|wrote|above|previous draft|\b(?:cc|bcc)\b|\b(?:e-?mail(?: address)?|address) (?:is|was)\b|\b(?:send|e-?mail) (?:it|that|this|the|my|draft|message|(?:revised|updated|final) (?:e-?mail|draft|message)) +)/i.test(
        normalized,
      ) &&
      !/^(?:email \S+@\S+: |send email to \S+ saying )/i.test(text)
    )
      return restartDraft;
    return;
  }
  if (ctx.by !== "photon")
    return "I can review this with you on your paired phone. Nothing was sent.";
  const draft = recentDraft(text, ctx);
  if (address && !draft) return restartDraft;
  if (!draft)
    return "I couldn’t match that to a recent draft in this conversation. Which message did you want to use? Nothing was sent.";
  if (/\[[^\]]+\]|\{[^}]+\}/.test(draft.subject + " " + draft.body))
    return "There are still blanks in the draft. What should I put there?";
  const salutation = /^(?:hi|hey|hello|dear) +([\p{L}'’-]+)/iu.exec(
    draft.body,
  )?.[1];
  if (
    recipient.name &&
    salutation &&
    salutation.toLowerCase() !== recipient.name.split(" ")[0].toLowerCase()
  )
    return "The greeting and recipient don’t match. Who should I address it to? Nothing was sent.";
  return (
    prepareDraftEmail(
      text,
      ctx,
      recipient.address,
      draft.subject,
      draft.body,
    ) ?? "I couldn’t prepare that email for review. Nothing was sent."
  );
}
