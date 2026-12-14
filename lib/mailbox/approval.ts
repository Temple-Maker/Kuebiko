import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { testInbox } from "../adapters/primitive";
import { active, current, get, type Context } from "../autonomy/state";
import { config } from "../config";
import { matchesInbound, pairing } from "../personal/tasks";
import { ledgerTime, type DB, type Message } from "../store";
import { latestBooking } from "./booking";
import { mailbox, sameInbox, type Draft } from "./state";

export const ttl = 5 * 60_000;
export type MailDraft = Draft & { approval?: string };
export type Answer = { text: string; ctx: Context; like?: string };
const iso = z.iso.datetime({ offset: true });
const providerId = /^[a-zA-Z0-9_-]{1,180}$/;

export function mailPreview(item: Draft) {
  const local = item.mode === "local";
  const label = local ? "Local only" : "Primitive";
  const question =
    item.channel === "web"
      ? "Type “send email” to " +
        (local
          ? "save this in your local test inbox"
          : "send this to your test inbox") +
        " or “discard email” to cancel. The draft expires five minutes after creation."
      : local
        ? "Should I save this in your local test inbox?"
        : "Should I send this to your test inbox?";
  return [
    label + " · To " + item.address + " · " + item.subject,
    "“" + item.body + "”",
    question,
  ].join("\n");
}

export const webMailStatus = (item: Draft) =>
  "Pending draft\n" + mailPreview(item);

// /api/state exposes a digest of the message ID. Require both the preview
// that the client saw and the exact proposal that is still open server-side.
export function webMailParent(db: DB, item: Draft, { text, ctx }: Answer) {
  const thread = db.messages.filter((m) => m.channel === "console");
  const prompt = thread.at(-2),
    reply = thread.at(-1);
  if (
    !prompt?.id ||
    !reply?.id ||
    !ctx.webMailId ||
    prompt.direction !== "out" ||
    reply.direction !== "in" ||
    [prompt, reply].some(
      (m) => m.failed || m.privateKind || m.notification || m.mocked,
    ) ||
    reply.text !== text ||
    item.subject !== "Test note " + item.id.slice(0, 8) ||
    (prompt.text !== mailPreview(item) &&
      prompt.text !== webMailStatus(item)) ||
    ctx.webMailId !==
      createHash("sha256").update(prompt.id).digest("hex").slice(0, 24)
  )
    return false;
  const asked = Date.parse(prompt.at),
    answered = Date.parse(reply.at);
  return (
    item.createdAt <= asked && asked <= answered && answered <= ledgerTime()
  );
}

// Only whole, unqualified answers count. Leave questions, edits, quoted
// replies and typed emoji alone. A native like has its own signed path.
export function mailDecision(text: string) {
  const reply = text
    .trim()
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/(?:\.|!{1,3})$/, "")
    .replace(/ +/g, " ")
    .replace(/,? (?:please|thanks|thank you)$/, "");
  if (
    /^(?:no|nope|nah|stop|never ?mind|hold off|skip it|discard it)$/.test(
      reply,
    ) ||
    /^(?:no,? )?(?:please )?(?:cancel(?: it)?|(?:don'?t|do not)(?: send(?: it| that| this)?)?)$/.test(
      reply,
    ) ||
    /^(?:cancel|discard|delete) (?:the )?(?:email|mail)(?: draft)?$/.test(reply)
  )
    return "discard";
  const prefix = /^(?:yes|yeah|yep|yup|sure|ok|okay|absolutely)(?:,? |$)/.exec(
    reply,
  );
  const rest = prefix ? reply.slice(prefix[0].length) : reply;
  if (prefix && !rest) return "send";
  if (
    /^(?:approve|please do|(?:that )?(?:looks|sounds) good(?: to me)?)$/.test(
      rest,
    ) ||
    /^(?:please )?(?:send (?:it|this|that|the email)|go ahead(?: and send it)?|go for it|do it)$/.test(
      rest,
    )
  )
    return "send";
}

// Route only replies addressed to a mail preview. Invalid replies to that
// preview must not fall through and approve an unrelated task.
export function targetsMail(db: DB, ctx: Context) {
  const preview = (m: Message) =>
    m.channel === "photon" &&
    m.direction === "out" &&
    /^(?:Primitive|Local only) · To [^\s]+ · Test note [a-f0-9]{8}\n/.test(
      m.text,
    );
  const last = db.messages.findLast(
    (m) => m.channel === "photon" && m.direction === "out",
  );
  return (
    (last && preview(last)) ||
    (!!ctx.parentMessageId &&
      db.messages.some(
        (m) => m.providerId === ctx.parentMessageId && preview(m),
      ))
  );
}

function signed(db: DB, row: Message, { text, ctx, like }: Answer) {
  const p = config.photon;
  if (
    p.mock ||
    !p.apiKey ||
    !p.webhookSecret ||
    !pairing(db) ||
    db.photonSpace?.personId === db.photonSpace?.senderId ||
    ctx.by !== "photon" ||
    !providerId.test(row.id) ||
    row.id !== ctx.photonId ||
    !matchesInbound(db, text, ctx) ||
    db.messages.some((m) => m.providerId === row.id) ||
    !iso.safeParse(ctx.sentAt).success ||
    !iso.safeParse(row.at).success
  )
    return false;
  const sent = Date.parse(ctx.sentAt!);
  const received = Date.parse(row.at);
  const now = Date.now();
  if (!(now - ttl < sent && sent <= received && received <= now)) return false;
  if (like === undefined)
    return !row.privateKind && !row.reactionTo && !row.reactionSource;
  return (
    process.env.KUEBIKO_RICH_MESSAGES === "1" &&
    like === ctx.parentMessageId &&
    row.privateKind === "reaction" &&
    row.reactionTo === like &&
    row.text === "👍" &&
    (row.reactionSource === "webhook" || row.reactionSource === "poll")
  );
}

// Bind the exact signed request and full draft, including the fields which
// aren't visible in the preview. An edited or replaced draft needs a new ask.
export function mailBinding(db: DB, item: Draft, request: Answer) {
  const source = db.messages.find((m) => m.id === request.ctx.photonId);
  if (
    !source ||
    !signed(db, source, request) ||
    !(Date.parse(source.at) <= item.createdAt)
  )
    return;
  return createHash("sha256")
    .update(
      JSON.stringify([
        pairing(db),
        source.id,
        source.at,
        source.photonOrigin?.sentAt,
        source.text,
        item.id,
        item.createdAt,
        item.channel,
        item.sourceRunId,
        mailPreview(item),
      ]),
    )
    .digest("hex");
}

function anotherQuestion(
  db: DB & { calReservations?: { draft?: { when: number } } },
) {
  const now = Date.now();
  const cal = db.calReservations?.draft;
  const contact = get<{ draft?: { created: number } }>(
    config.dataDir,
    "contact-email.json",
  )?.draft;
  const job = current();
  return (
    db.careDialog ||
    db.runs.some((run) => !run.endedAt) ||
    db.approvals.some((a) => a.status === "pending") ||
    (cal && cal.when + ttl > now) ||
    (contact && contact.created + ttl > now) ||
    existsSync(path.join(config.dataDir, "contact-email.json.lock")) ||
    (job && active(job.status)) ||
    db.messages.some(
      (m) =>
        m.channel === "photon" &&
        m.direction === "out" &&
        !m.failed &&
        ((m.callbackOffer &&
          !m.callbackOffer.closedAt &&
          m.callbackOffer.expiresAt > now) ||
          (m.phoneOffer &&
            !m.phoneOffer.answeredAt &&
            Date.parse(m.at) + 3_600_000 > now)),
    )
  );
}

// Check both when offering a reaction target and again at the point of claim.
export function mailParent(
  db: DB,
  item: MailDraft,
  answer?: Answer,
): Message | undefined {
  const dest = testInbox();
  const now = Date.now();
  if (
    !dest ||
    !sameInbox(item, dest) ||
    !item.approval ||
    item.channel !== "photon" ||
    !(item.createdAt <= now && now < item.createdAt + ttl) ||
    item.subject !== "Test note " + item.id.slice(0, 8)
  )
    return;
  const thread = db.messages.filter((m) => m.channel === "photon");
  const source = thread.at(answer ? -3 : -2);
  const question = thread.at(answer ? -2 : -1);
  if (
    !source ||
    !question ||
    question.direction !== "out" ||
    question.mocked !== false ||
    question.failed ||
    question.privateKind ||
    question.notification ||
    question.callbackOffer ||
    question.phoneOffer ||
    question.replyTo !== source.id ||
    !question.id ||
    !question.providerId ||
    !providerId.test(question.providerId) ||
    question.text !== mailPreview(item) ||
    !(
      item.createdAt <= Date.parse(question.at) &&
      Date.parse(question.at) <= now
    ) ||
    db.messages.some(
      (m) =>
        m.id === question.providerId ||
        (m !== question &&
          (m.providerId === question.providerId ||
            m.id === question.id ||
            m.replyTo === source.id)),
    ) ||
    mailBinding(db, item, {
      text: source.text,
      ctx: {
        by: "photon",
        photonId: source.id,
        sentAt: source.photonOrigin?.sentAt,
      },
    }) !== item.approval
  )
    return;
  if (answer) {
    const { ctx } = answer;
    if (
      !signed(db, thread.at(-1)!, answer) ||
      (ctx.parentMessageId !== undefined &&
        ctx.parentMessageId !== question.providerId) ||
      !(Date.parse(question.at) <= Date.parse(ctx.sentAt!))
    )
      return;
  }
  if (
    db.messages.filter((m) => m.reactionTo === question.providerId).length !==
      (answer?.like ? 1 : 0) ||
    anotherQuestion(db)
  )
    return;
  if (item.sourceRunId) {
    const booking = latestBooking();
    if (booking?.run.id !== item.sourceRunId || booking.body !== item.body)
      return;
  }
  return question;
}

export function pendingMailParent(db: DB): Message | undefined {
  if (process.env.KUEBIKO_RICH_MESSAGES !== "1") return;
  try {
    const { draft, last } = mailbox();
    if (draft && draft.id !== last?.id) return mailParent(db, draft);
  } catch {
    // An incomplete or unreadable ledger can never authorize a reaction.
    return;
  }
}
