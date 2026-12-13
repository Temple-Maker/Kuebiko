import { savedSources } from "../adapters/research-reply";
import { verifiedMailRequest } from "../autonomy/mail";
import type { Context } from "../autonomy/state";
import { read, type Message } from "../store";
import { requestAfterCourtesy } from "./request-language";

// An explicit request for the citations of a particular answer only.
// Don't capture a new search, an action, or a request to send to someone else.
const request =
  /^(?:(?:can|could|will|would) (?:you |i (?:get|have|see) ))?(?:please )?(?:(?:show|give|share|send|paste|include|cite)(?: me)? )?(?:(?:your|some|any|the|those|these|both|all|their) )?(?:links?|urls?|sources?|references?|citations?)(?: (?:for|to|on) (?:that|these|this|those|them|both|those places|those restaurants|both places|the restaurants|that answer))?(?:,? please)?[?!.]*$/i;
const attribution =
  /^(?:where (?:did you (?:get|find|see|read) (?:that|this|those|it|that info|that information)|(?:is|are) (?:this|that|these|those) from)|what(?:['’]s| is| are| were) (?:the |your )?sources?|(?:what|which) sources? did you (?:use|check))[?!.]*$/i;
const reset =
  /^(?:(?:can|could|would) you )?(?:please +)?(?:forget\b|(?:clear|delete|remove|stop (?:using|remembering|sharing)) (?:my |the )?(?:(?:current|shared|saved) )?(?:location|pin|profile|preferences?|memory)\b)/i;

export function sourceReply(text: string, ctx: Context) {
  if (ctx.by !== "photon" || text.length > 180) return;
  const query = requestAfterCourtesy(text);
  if (!request.test(query) && !attribution.test(query)) return;
  const missing = "I couldn’t match that to a recent answer with sources.";
  if (!verifiedMailRequest(text, ctx)) return missing;
  const { messages } = read();
  const cutoff = messages.findLastIndex(
    (m) =>
      m.direction === "in" &&
      m.channel !== "email" &&
      reset.test(m.text.trim()),
  );
  const rows = messages.slice(cutoff + 1).filter((m) => m.channel === "photon");
  const current = rows.at(-1);
  if (current?.id !== ctx.photonId || current?.privateKind) return missing;
  const sent = Date.parse(ctx.sentAt!);
  const parent = ctx.parentMessageId;
  const eligible = (m: Message) =>
    m.direction === "out" &&
    !m.failed &&
    m.mocked === false &&
    !!m.providerId &&
    !m.privateKind &&
    !m.notification &&
    !m.phoneOffer &&
    !m.callbackOffer &&
    Date.parse(m.at) <= sent &&
    sent - Date.parse(m.at) < 30 * 60_000;
  // Either the immediately preceding answer or one exact selected reply.
  // A bad thread must never fall through to the newest result.
  const matches =
    parent == null
      ? rows.slice(-2, -1)
      : rows.filter(
          (m) =>
            m.providerId === parent ||
            (m.direction === "out" && m.replyTo === parent),
        );
  const reply = matches[0];
  if (
    matches.length !== 1 ||
    !reply ||
    !eligible(reply) ||
    messages.filter((m) => m.providerId === reply.providerId).length !== 1
  )
    return missing;
  const original = rows.filter((m) => m.id === reply.replyTo);
  const question = original[0];
  const a = question?.photonOrigin,
    b = current?.photonOrigin;
  if (
    !a ||
    !b ||
    original.length !== 1 ||
    question.direction !== "in" ||
    question.failed ||
    question.mocked ||
    question.privateKind ||
    Date.parse(question.at) > Date.parse(reply.at) ||
    a.projectId !== b.projectId ||
    a.spaceId !== b.spaceId ||
    a.senderId !== b.senderId ||
    a.personId !== b.personId
  )
    return missing;
  const links = savedSources(reply);
  return links?.length ? [...new Set(links)].join("\n") : missing;
}
