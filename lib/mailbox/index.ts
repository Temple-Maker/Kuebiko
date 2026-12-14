import { latestBooking, bookingSelection, reservationEmail } from "./booking";
import { createHash, randomUUID } from "node:crypto";
import { deliverDraft, inboxLetters, testInbox } from "../adapters/primitive";
import type { Context } from "../autonomy/state";
import { config } from "../config";
import { ledgerTime, read, update, type DB } from "../store";
import {
  changeMailbox,
  mailbox,
  sameInbox,
  type Destination,
  type Outcome,
} from "./state";
import { mailEvent } from "./trace";
import {
  mailBinding,
  mailDecision,
  mailParent,
  mailPreview,
  webMailParent,
  webMailStatus,
  targetsMail,
  ttl,
  type Answer,
  type MailDraft,
} from "./approval";
export { pendingMailParent } from "./approval";

const mismatch =
  "I couldn’t match that reply to a current draft. Nothing sent.";

const statusText: Record<Outcome, string> = {
  sending:
    "I started the submission. Check the test inbox before trying again.",
  local: "Saved in the local test inbox. No external email went out.",
  delivered: "Primitive confirmed delivery to the test inbox.",
  accepted: "Primitive accepted the email. Delivery is still unconfirmed.",
  failed: "I couldn’t deliver that email. Check the test mailbox setup.",
  unknown:
    "I couldn’t verify delivery. Check the test inbox before creating another draft.",
};

function preview(text: string, length: number) {
  const safe = text
    .replace(/[\p{Cc}\p{Cf}]/gu, " ")
    .replace(/(?:[a-z]+:\/\/|www\.)\S+/gi, "[link hidden]")
    .replace(/\b(?:sk-|whsec_|prim_|Bearer )\S+/gi, "[hidden]")
    .replace(/(?:\d[ -]*){13,19}/g, "[hidden]")
    .replace(/\s+/g, " ")
    .trim();
  return safe.length > length ? safe.slice(0, length) + "…" : safe;
}

async function inspect(dest: Destination, selector?: string) {
  const letters = inboxLetters(dest);
  const label =
    dest.mode === "local" ? "Local test inbox" : "Primitive test inbox";
  if (selector === undefined) {
    await mailEvent("list", dest.mode, "ok");
    if (!letters.length)
      return label + " is empty. You can draft an email to yourself.";
    const topics = letters
      .slice(0, 4)
      .map((m, i) => i + 1 + ". " + (preview(m.subject, 60) || "(no subject)"));
    return `${label} · ${letters.length} total. ${topics.join(" ")}`;
  }
  const letter = /^\d+$/.test(selector)
    ? letters[Number(selector) - 1]
    : letters.find((m) =>
        m.subject.toLowerCase().includes(selector.toLowerCase()),
      );
  await mailEvent("read", dest.mode, letter ? "ok" : "missing");
  if (!letter) return "I couldn’t find that message in the test inbox.";
  const header = [
    label,
    letter.from,
    // Seed mail has a date only. Actual receipts have an instant in UTC.
    /^\d{4}-\d{2}-\d{2}$/.test(letter.date) ||
    !Number.isFinite(Date.parse(letter.date))
      ? letter.date.slice(0, 10)
      : new Date(letter.date).toLocaleString("en-US", {
          month: "short",
          day: "numeric",
          year: "numeric",
          hour: "numeric",
          minute: "2-digit",
          timeZone: "America/Los_Angeles",
          timeZoneName: "short",
        }),
    preview(letter.subject, 80),
  ];
  return `${header.join(" · ")}\n“${preview(letter.body, 600)}”`;
}

function draftEmail(
  dest: Destination,
  request: Answer,
  body: string,
  sourceRunId?: string,
) {
  const channel = request.ctx.by;
  if (
    !body ||
    /^(?:to|cc|bcc|from)\b/i.test(body) ||
    /@|https?:|www\.|[\p{Cc}\p{Cf}]|\b(?:sk-|whsec_|prim_|Bearer )|(?:\d[ -]*){13,19}/iu.test(
      body,
    ) ||
    body.length > 400
  )
    return {
      ok: false,
      text: "I can draft up to 400 characters of synthetic text for the test inbox only. Leave out addresses, links, and private details.",
    };
  return changeMailbox((box) => {
    const createdAt = channel === "web" ? ledgerTime() : Date.now();
    if (box.draft && createdAt < box.draft.createdAt + ttl)
      return {
        ok: false,
        text:
          "There’s already a draft waiting. I’ve left it as it was." +
          (channel === "web" && box.draft.channel === channel
            ? " Ask for “email status” to review it."
            : ""),
      };
    const id = randomUUID();
    const subject = "Test note " + id.slice(0, 8);
    const item: MailDraft = {
      ...dest,
      id,
      channel,
      sourceRunId,
      createdAt,
      subject,
      body,
    };
    if (channel === "photon" && !config.photon.mock) {
      item.approval = mailBinding(read(), item, request);
      if (!item.approval)
        return {
          ok: false,
          text: "I couldn’t verify that request. No draft created.",
        };
    }
    box.draft = item;
    return { ok: true, text: mailPreview(item) };
  });
}

async function confirm(dest: Destination, answer: Answer, discard = false) {
  const { by: channel, sentAt, photonId } = answer.ctx;
  const signed = channel === "photon" && !config.photon.mock;
  const web = channel === "web";
  const claim = (db?: DB) =>
    changeMailbox((box) => {
      const item: MailDraft | undefined = box.draft;
      if (!item || item.channel !== channel || item.id === box.last?.id) return;
      if (signed) {
        if (!db || !mailParent(db, item, answer)) return;
      } else if (
        item.approval ||
        answer.like ||
        answer.ctx.parentMessageId !== undefined ||
        (web && (!db || !webMailParent(db, item, answer)))
      )
        return;
      const time = web ? ledgerTime() : Date.now();
      if (
        !sameInbox(item, dest) ||
        time < item.createdAt ||
        time >= item.createdAt + ttl
      ) {
        delete box.draft;
        return;
      }
      if (channel === "photon" || sentAt !== undefined) {
        const sent = Date.parse(sentAt || "");
        if (!(sent >= item.createdAt && sent <= time + 5000)) return;
      }
      if (!signed && item.sourceRunId) {
        const current = latestBooking();
        if (
          current?.run.id !== item.sourceRunId ||
          current.body !== item.body ||
          item.subject !== "Test note " + item.id.slice(0, 8)
        ) {
          delete box.draft;
          return;
        }
      }
      // Claim before awaiting the network so concurrent or repeated replies lose.
      delete box.draft;
      if (discard) return item;
      const receipt = {
        ...dest,
        id: item.id,
        status: "sending" as const,
        sourceRunId: item.sourceRunId,
        digest: createHash("sha256").update(item.body).digest("hex"),
        ...(signed &&
          photonId && {
            approvalDigest: createHash("sha256").update(photonId).digest("hex"),
          }),
      };
      box.last = receipt;
      return item;
    });
  const draft = signed || web ? update(claim) : claim();
  if (!draft) {
    await mailEvent(discard ? "cancel" : "send", dest.mode, "blocked");
    return web
      ? mismatch + " Ask for “email status” to check the draft."
      : mismatch;
  }
  if (discard) {
    await mailEvent("cancel", dest.mode, "ok");
    return "I discarded the email draft.";
  }
  const result = await deliverDraft(draft).catch(() => "unknown" as const);
  changeMailbox((box) => {
    if (box.last?.id === draft.id) box.last.status = result;
  });
  await mailEvent("send", dest.mode, result, draft.sourceRunId);
  return statusText[result];
}

export async function handleMailReply(
  text: string,
  ctx: Context,
): Promise<string | undefined> {
  if (ctx.by !== "photon" || config.photon.mock) return;
  const decision = text.trim() === "send email" ? "send" : mailDecision(text);
  if (!decision || !targetsMail(read(), ctx)) return;
  const dest = testInbox();
  if (!dest) return mismatch;
  return confirm(dest, { text: text.trim(), ctx }, decision === "discard");
}

export async function handleMailLike(
  parent: string,
  ctx: Context,
): Promise<string | undefined> {
  if (
    ctx.by !== "photon" ||
    config.photon.mock ||
    process.env.KUEBIKO_RICH_MESSAGES !== "1" ||
    !parent?.trim() ||
    parent !== ctx.parentMessageId
  )
    return;
  const dest = testInbox();
  if (!dest) return mismatch;
  return confirm(dest, { text: "👍", ctx, like: parent });
}

export async function handleBookingMailText(text: string, context: Context) {
  const selection = bookingSelection(text, "email", context);
  if (!selection) return;
  if (selection.kind === "question") return selection.text;
  if (selection.kind === "cal") {
    if (context.by !== "photon")
      return "Ask from your paired phone to review a copy for the saved Cal.com attendee. Nothing sent.";
    const mail = reservationEmail(selection.booking.id);
    if (!mail)
      return "I can’t verify the attendee email for this booking. Please check your original Cal.com confirmation. Nothing sent.";
    const { prepareDraftEmail } = await import("../personal/contacts");
    return prepareDraftEmail(
      text,
      context,
      mail.to,
      mail.subject,
      mail.body,
      "reservation",
      selection.booking.id,
    );
  }
  if (!["web", "photon"].includes(context.by)) return;
  const booking = latestBooking();
  if (!booking)
    return "I couldn’t verify a current booking confirmation. No email drafted.";
  const dest = testInbox();
  if (!dest)
    return "The managed test inbox isn’t configured. I haven’t sent anything.";
  const reply = draftEmail(
    dest,
    { text, ctx: context },
    booking.body,
    booking.run.id,
  );
  await mailEvent(
    "draft",
    dest.mode,
    reply.ok ? "ok" : "blocked",
    booking.run.id,
  );
  return reply.text;
}

export async function handleMailText(
  text: string,
  context: Context = { by: "web" },
): Promise<string | undefined> {
  const request = text.trim();
  const decision = await handleMailReply(request, context);
  if (decision !== undefined) return decision;
  const booking = await handleBookingMailText(request, context);
  if (booking !== undefined) return booking;
  if (!/\b(?:e-?mails?|inbox|mail)\b/i.test(request)) return;
  const dest = testInbox();
  if (!dest)
    return "The managed test inbox isn’t configured. I haven’t sent anything.";
  const channel = context.by;
  const source = { text: request, ctx: context };
  if (!["web", "photon"].includes(channel))
    return "Use your paired phone or the test chat for email.";

  if (request === "send email") return confirm(dest, source);
  if (
    /^(?:cancel|discard|delete) (?:the )?(?:email|mail)(?: draft)?[.!]?$/i.test(
      request,
    )
  ) {
    if (channel === "web" || !config.photon.mock)
      return confirm(dest, source, true);
    const removed = changeMailbox((box) => {
      const item: MailDraft | undefined = box.draft;
      if (
        item?.channel !== channel ||
        item.approval ||
        context.parentMessageId !== undefined
      )
        return false;
      delete box.draft;
      return true;
    });
    await mailEvent("cancel", dest.mode, removed ? "ok" : "missing");
    return removed
      ? "I discarded the email draft."
      : "No email draft is waiting here.";
  }
  if (/^(?:email|mail) status[.?]?$/i.test(request)) {
    const { last, draft } = mailbox();
    await mailEvent("status", dest.mode, "ok");
    if (
      draft?.channel === channel &&
      sameInbox(draft, dest) &&
      (channel === "web" ? ledgerTime() : Date.now()) < draft.createdAt + ttl
    )
      return channel === "web"
        ? webMailStatus(draft)
        : "I have a pending draft for " +
            draft.address +
            ". “" +
            draft.body +
            "”";
    return last && sameInbox(last, dest)
      ? last.received && dest.mode === "primitive"
        ? "I matched the signed inbox delivery to your exact draft."
        : statusText[last.status]
      : "No recent test email here.";
  }

  const prompt = request.replace(
    /^(?:(?:can|could|would) you )?(?:please )?/i,
    "",
  );
  const draft =
    /^(?:draft|compose|write) (?:me )?(?:(?:an?|the) )?(?:e-?mail|mail)\b(?: to (?:the |my )?test inbox)?(?:\s+(saying|that says|with the text|asking|requesting)\b)?\s*:?\s*([\s\S]*)$/i.exec(
      prompt,
    );
  if (draft) {
    let body = draft[2].replace(/^["“](.+)["”]$/, "$1").trim();
    if (!body) return "What would you like the email to say?";
    if (
      /^asking$/i.test(draft[1]) &&
      /^(?:if|whether|when|where|what|how|why)\b/i.test(body)
    )
      body = "Could you let me know " + body.replace(/[?.!]+$/, "") + "?";
    if (
      /^requesting$/i.test(draft[1]) ||
      (/^asking$/i.test(draft[1]) && /^for /i.test(body))
    )
      body =
        "Could you please send " +
        body.replace(/^for /i, "").replace(/[?.!]+$/, "") +
        "?";
    const reply = draftEmail(dest, source, body);
    await mailEvent("draft", dest.mode, reply.ok ? "ok" : "blocked");
    return reply.text;
  }

  const open =
    /^(?:open|read|show)(?: me)? (?:my |the )?(?:(latest|last|newest) )?(?:e-?mail|mail)(?: (?:number |#)?(\d+)| (?:about|titled|with subject) (.+?))?[.?!]?$/i.exec(
      prompt,
    );
  if (open && (open[1] || open[2] || open[3]))
    return inspect(dest, open[2] || open[3] || "1");
  if (
    /\binbox\b/i.test(prompt) ||
    /^(?:(?:show|read|list|check|open) (?:me )?)?(?:my )?(?:latest |recent |new )?(?:e-?mails?|mail)[.?!]?$/i.test(
      prompt,
    ) ||
    /^(?:do i have (?:any )?|any )(?:new )?e-?mails?[.?!]?$/i.test(prompt)
  ) {
    const summary = await inspect(dest);
    if (!process.env.KUEBIKO_CONTACTS || /\btest inbox\b/i.test(prompt))
      return summary;
    return (
      summary +
      "\nFor messages from saved contacts, ask for “contact inbox” on your paired phone."
    );
  }
  return "What would you like me to do with your test inbox?";
}
