import { createHash, randomUUID } from "node:crypto";
import type { DB, Message } from "../store";
import type { WebPage, openWeb } from "./browser";
import type { OperatorIO } from "./operator";
import { callbackShape } from "./callback";
import { assessWebResult } from "./result";
import { safeWebUrl } from "./urls";

// A proposal may be created only for a configured appointment site. It
// describes exactly one callback request and never unlocks general consent.
export type CallbackOffer = {
  newPatient?: boolean;
  id: string;
  url: string;
  digest: string;
  contactHash: string;
  promptHash: string;
  expiresAt: number;
  closedAt?: number;
  approvedBy?: string;
  owner?: string;
};
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const fields = (p: OperatorIO["contact"]) => [p?.name, p?.email, p?.phone];
const bound = (p: OperatorIO["contact"]) => hash(JSON.stringify(fields(p)));
export const consentQuestion = (host: string) =>
  host +
  " requires SMS opt-in. Is it okay to receive texts from them and send your callback request? Message and data rates may apply.";
export function makeOffer(
  page: WebPage,
  contact: OperatorIO["contact"],
  prompt?: string,
  newPatient = false,
) {
  const form = callbackShape(page);
  if (
    !form ||
    form.consent.checked ||
    !safeWebUrl(page.url) ||
    fields(contact).some((x) => !x?.trim())
  )
    return;
  const detail = prompt ?? consentQuestion(new URL(page.url).hostname);
  if (
    !/SMS/i.test(detail) ||
    !/consent|opt.in/i.test(detail) ||
    !/submit|send/i.test(detail)
  )
    return;
  const offer: CallbackOffer = {
    newPatient,
    id: randomUUID(),
    url: page.url,
    digest: form.digest,
    contactHash: bound(contact),
    promptHash: hash(detail),
    expiresAt: Date.now() + 30 * 60_000,
  };
  return { detail, offer };
}

// Must be called under the ledger lock. Decline, a newer proposal, a
// changed recipient, a changed question or expiry invalidates a decision.
export function takeOffer(
  db: DB,
  row: Message,
  owner: string,
  answerId: string,
  sent: number,
  yes: boolean,
) {
  const offer = row.callbackOffer;
  if (
    !offer ||
    !owner ||
    !answerId.trim() ||
    sent > Date.now() ||
    sent <= Date.now() - 300000 ||
    offer.owner !== owner ||
    offer.closedAt ||
    offer.expiresAt <= Date.now() ||
    offer.expiresAt <= sent ||
    row.failed ||
    row.mocked !== false ||
    !row.providerId ||
    row.direction !== "out" ||
    row.channel !== "photon" ||
    hash(row.text) !== offer.promptHash ||
    !(sent >= Date.parse(row.at)) ||
    db.messages.findLast((m) => m.callbackOffer) !== row
  )
    return;
  offer.closedAt = Date.now();
  if (yes) offer.approvedBy = answerId;
  return { ...offer };
}

export async function performCallback(
  offer: CallbackOffer,
  browser: Pick<Awaited<ReturnType<typeof openWeb>>, "look" | "act">,
  io: OperatorIO,
) {
  const failed = {
    status: "failed" as const,
    detail:
      "The form, contact details or permission changed. I stopped without submitting.",
  };
  if (
    !offer.approvedBy ||
    !offer.closedAt ||
    !offer.owner ||
    offer.expiresAt <= Date.now() ||
    fields(io.contact).some((x) => !x?.trim()) ||
    bound(io.contact) !== offer.contactHash
  )
    return failed;
  const values = {
    name: io.contact!.name!,
    email: io.contact!.email!,
    phone: io.contact!.phone!,
    comments:
      (offer.newPatient ? "I am a new patient. " : "") +
      "Please call me to arrange an appointment.",
  };
  const names = ["name", "email", "phone", "comments"] as const;
  // Compare every fresh snapshot. Do not ask a language model to interpret
  // a grant, choose a checkbox, supply facts or decide whether to retry.
  for (let step = 0; step <= 5; step++) {
    io.check();
    const page = await browser.look();
    const form = callbackShape(page);
    if (
      !form ||
      bound(io.contact) !== offer.contactHash ||
      page.url !== offer.url ||
      offer.digest !== form.digest ||
      offer.expiresAt <= Date.now() ||
      form.consent.checked !== (step === 5) ||
      names.some((k, i) => form[k].filled !== i < step)
    )
      return failed;
    io.check();
    if (step < 4) {
      const k = names[step];
      io.progress("fill");
      await browser.act({ op: "fill", ref: form[k].ref, value: values[k] });
    } else if (step === 4) {
      io.progress("click");
      await browser.act({ op: "click", ref: form.consent.ref });
    } else {
      io.claim();
      io.progress("commit");
      try {
        await browser.act({ op: "click", ref: form.button.ref });
        io.progress("verify");
        for (let n = 0; n < 12; n++) {
          await io.wait();
          const after = await browser.look();
          const result = assessWebResult(page, after, form.button, "submit");
          if (result.status === "failed" && after.validation)
            io.validation?.(after.validation);
          if (result.status !== "uncertain") return result;
        }
      } catch {}
      return {
        status: "uncertain" as const,
        detail:
          "I couldn’t verify whether the office received it. I won’t send a second request.",
      };
    }
  }
  return failed;
}
