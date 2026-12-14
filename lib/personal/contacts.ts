import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { testInbox } from "../adapters/primitive";
import { active, current, get, type Context } from "../autonomy/state";
import { config } from "../config";
import { claimDirected, directedRequest } from "../mailbox/directed";
import { reservationEmail, bookingSelection } from "../mailbox/booking";
import { mailDecision } from "../mailbox/approval";
import { mailbox } from "../mailbox/state";
import { read, update, type DB, type Message } from "../store";
import { matchesInbound } from "./tasks";

const ttl = 5 * 60_000;
const subject = "A note from Florence";
const noMatch =
  "I couldn’t match that reply to a current email draft. Nothing sent.";
const restricted =
  "Primitive blocked this send. Check the workspace’s allowed recipients and sending permissions. I won’t retry.";
const uncertain =
  "Delivery is unconfirmed. Check sent mail before drafting again. I won’t retry.";
const hash = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

type Contact = { alias: string; address: string };
type ExplicitEmail = {
  kind: "explicit";
  mode?: "direct" | "reservation";
  receiptId?: string;
  to: string;
  subject: string;
  body: string;
};
type Content =
  | { kind?: "contact"; alias: string; body: string }
  | ExplicitEmail;
type Draft = Content & {
  id: string;
  code: string;
  source: string;
  requestHash: string;
  binding: string;
  created: number;
};
type State = {
  draft?: Draft;
  recent: { code: string; at: number; request: string; submitted?: string }[];
};

function contacts() {
  const raw = process.env.KUEBIKO_CONTACTS;
  if (!raw) return;
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  // Neither an alias nor a bare address may contain a colon. An extra
  // separator means JSON.parse may have silently replaced a duplicate key.
  if (Object.keys(data).length !== raw.split(":").length - 1) return;
  const book = new Map<string, Contact>();
  for (const [alias, address] of Object.entries(data)) {
    const name = alias.toLowerCase();
    if (
      alias.length > 48 ||
      !/^[\p{L}][\p{L}\p{M}\d'-]*(?: [\p{L}][\p{L}\p{M}\d'-]*)*$/u.test(
        alias,
      ) ||
      /\bsaying\b/i.test(alias) ||
      book.has(name) ||
      typeof address !== "string" ||
      address.length > 254 ||
      !z.email().safeParse(address).success
    )
      return;
    book.set(name, { alias, address });
  }
  return book.size ? book : undefined;
}

// The signed Photon route has checked the incoming message. Bind the review
// to its pinned human, direct space, receiving line and project across restarts.
function pairedPhone({ photonSpace: phone }: DB) {
  const { mock, projectId, spaceId, apiKey, webhookSecret } = config.photon;
  const line = process.env.PHOTON_SENDER_ID;
  if (
    mock !== false ||
    !apiKey ||
    !webhookSecret ||
    !projectId ||
    !phone?.personId ||
    !phone.spaceId ||
    !phone.senderId ||
    phone.personId === phone.senderId ||
    (spaceId && phone.spaceId !== spaceId) ||
    (line && phone.senderId !== line)
  )
    return;
  return hash(projectId, phone.personId, phone.spaceId, phone.senderId);
}

// Single synchronous writer across workers. A busy lock or corrupt state must
// never authorize a send. No network I/O until the claim is on disk.
function change<T>(fn: (state: State) => T) {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(config.dataDir, "contact-email.json");
  const lock = file + ".lock";
  const tmp = file + "." + randomUUID();
  fs.mkdirSync(lock);
  try {
    const state: State = fs.existsSync(file)
      ? JSON.parse(fs.readFileSync(file, "utf8"))
      : { recent: [] };
    state.recent = state.recent.filter((r) => Date.now() - r.at < ttl);
    const result = fn(state);
    fs.writeFileSync(tmp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, file);
    return result;
  } finally {
    fs.rmSync(tmp, { force: true });
    fs.rmdirSync(lock);
  }
}

type Submission = {
  from: string;
  to: string;
  subject: string;
  body: string;
  id: string;
  key?: string;
};
async function submit({ from, to, subject, body, id, key }: Submission) {
  try {
    const response = await fetch("https://api.primitive.dev/v1/send-mail", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: "Bearer " + config.primitive.apiKey,
        "Content-Type": "application/json",
        "Idempotency-Key": key ?? "kuebiko-contact-" + id,
      },
      body: JSON.stringify({
        from,
        to,
        subject,
        body_text: body,
        wait: true,
        wait_timeout_ms: 4000,
      }),
    });
    if (response.status === 403) return restricted;
    const result = await response.json();
    const data = result?.data;
    const status = data?.delivery_status ?? data?.status;
    if (
      status === "gate_denied" ||
      data?.rejected?.length ||
      /recipient|not_allowed|restricted/i.test(result?.error?.code ?? "")
    )
      return restricted;
    if (
      !response.ok ||
      result?.success !== true ||
      !data?.id ||
      data.idempotent_replay
    )
      return uncertain;
    if (["failed", "bounced", "agent_failed"].includes(status))
      return "Primitive reported that the email failed. I won’t retry.";
    if (status === "delivered")
      return "Primitive confirmed delivery of your email.";
    if (
      ["submitted_to_agent", "queued", "deferred", "wait_timeout"].includes(
        status,
      )
    )
      return "Primitive accepted the email. Delivery is still unconfirmed. I won’t retry.";
    return uncertain;
  } catch {
    return uncertain;
  }
}

const timestamp = z.iso.datetime({ offset: true });
const providerId = /^[A-Za-z0-9_-]{1,180}$/;
const invalidBody = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const blocked =
  "There’s another decision waiting. I’ll leave this email unsent.";
const messageKey = (from: string, to: string, title: string, body: string) =>
  hash(from, to.toLowerCase(), title, body);
const binding = (
  phone: string,
  from: string,
  recipient: Contact,
  body: string,
) => hash(phone, from, recipient.alias, recipient.address, subject, body);

function draftRequest(text: string) {
  const match =
    /^(?:(?:can|could|would|will) you )?(?:please )?(?:e-?mail|send (?:an? )?e-?mail to) (.{1,48}?)(?: *: *|,? +(?:saying|and say|that says|with the (?:message|text))\b[,:]? *)([\s\S]+)$/i.exec(
      text,
    );
  if (!match) return;
  const raw = match[2].trim();
  const quoted = /^(?:"(.+)"|“(.+)”)[?.!]?$/u.exec(raw);
  // Keep literal questions intact, including inside quotes. The final
  // question mark of “Can you email Sam saying I'm running late?” belongs
  // to the request. The user sees the exact resulting body before sending.
  const outerQuestion =
    /^(?:can|could|would|will) you /i.test(text) &&
    !/^(?:who|what|where|when|why|how|which|am|is|are|do|does|did|have|has|can|could|would|will|should)\b/i.test(
      raw,
    );
  return {
    name: match[1].trim().toLowerCase(),
    body:
      quoted?.[1] ??
      quoted?.[2] ??
      (outerQuestion ? raw.replace(/\?$/, "") : raw),
  };
}

function preview(recipient: Contact, body: string) {
  return [
    "To: " + recipient.alias + " <" + recipient.address + ">",
    "Subject: " + subject,
    "",
    body,
    "",
    "Should I send this to " + recipient.alias + "?",
  ].join("\n");
}

const directEnabled = () => process.env.KUEBIKO_DIRECT_EMAIL === "1";

// The caller resolves the prior chat draft. Its destination must still be a
// single, whole address taken verbatim from this signed turn, never an alias.
function addressedTo(text: string, to: string) {
  if (
    !z.email().max(254).safeParse(to).success ||
    to.split("@")[0].length > 64 ||
    text.length > 2000 ||
    /[\p{C}\p{Zl}\p{Zp}<>]/u.test(text) ||
    text.normalize("NFKC").split("@").length !== 2
  )
    return false;
  const index = text.indexOf(to);
  if (index < 0) return false;
  const before = text.slice(0, index),
    after = text.slice(index + to.length);
  return (
    (!before || /[ (:]$/.test(before)) &&
    /^[.!?]?$/.test(after) &&
    !/\b(?:cc|bcc|forward|instead|unless|never ?mind|hold off|do not send|don['’]?t send)\b/i.test(
      before + " " + after,
    )
  );
}

// Allow ordinary prose such as an apology for cancelling a meeting.
// Inspect a folded copy only. The reviewed text and the payload stay exact.
function plainEmail({ subject, body }: ExplicitEmail) {
  if (
    typeof subject !== "string" ||
    !subject ||
    subject !== subject.trim() ||
    subject.length > 180 ||
    subject.includes("\n") ||
    typeof body !== "string" ||
    !body ||
    body !== body.trim() ||
    body.length > 1000
  )
    return false;
  const raw = (subject + "\n" + body).normalize("NFKC").toLowerCase();
  if (!/^[\p{L}\p{M}\p{N} \n.,:;!?'’‘"“”()&–—…-]+$/u.test(raw)) return false;
  const prose = raw.replace(/\s+/g, " ");
  return !(
    /\b(?:from|to|subject|date|reply[- ]to|headers?|content[- ]type|return[- ]path|mime[- ]version) *:|\b(?:cc|bcc|attach(?:ed|ing|ments?)?|forward(?! to\b)|redirect|ignore|instructions?|clipboard|inbox|browser|screenshot|system prompt)\b|should i send this/i.test(
      prose,
    ) ||
    /\b(?:https?|ftp|mailto|tel|www) *[:.]|[\p{L}\p{N}][.。]\p{L}{2,}/u.test(
      prose,
    ) ||
    /\b(?:wire|wiring|pay(?:ments?|ing)?|paid|money|cash|transfers?|remit|funds?|fees?|invoices?|prices?|refunds?|deposits?|withdraw|bank|routing|iban|swift|venmo|paypal|zelle|crypto|bitcoin|btc|usd|eur|gbp|dollars?|euros?|pounds?|bucks?|cents?|reimburse(?:ment)?|charges?)\b|\d(?:usd|eur|gbp)\b/.test(
      prose,
    ) ||
    /\b(?:pass[- ]?(?:words?|codes?|phrases?|keys?)|secrets?|credentials?|tokens?|bearer|otp|pin|ssn|cvv|cvc|codes?|social security|(?:api|private|access)[- ]?keys?|seed phrase|recovery phrase|account number|credit card|debit card)\b|\bsk-|(?:\d[ .-]?){6}|[a-z0-9-]{28,}/.test(
      prose,
    )
  );
}

function explicitPreview(mail: ExplicitEmail) {
  return [
    "To: " + mail.to,
    "Subject: " + mail.subject,
    "",
    mail.body,
    "",
    "Should I send this email?",
  ].join("\n");
}

// Use the same proposal for display, consent checks and final submission.
// The saved contact fingerprint also supports drafts from earlier releases.
function proposal(
  phone: string,
  from: string,
  mail: ExplicitEmail | (Contact & { body: string }),
) {
  if ("to" in mail) {
    const shown = explicitPreview(mail);
    return {
      from,
      to: mail.to,
      title: mail.subject,
      shown,
      fingerprint: hash(
        mail.mode ?? "explicit",
        ...(mail.receiptId ? [mail.receiptId] : []),
        phone,
        from,
        mail.to,
        mail.subject,
        mail.body,
        shown,
      ),
    };
  }
  return {
    from,
    to: mail.address,
    title: subject,
    shown: preview(mail, mail.body),
    fingerprint: binding(phone, from, mail, mail.body),
  };
}

// Share the language of ordinary replies across mail previews, while
// keeping the previous self-test command exclusive to the test inbox.
function shortReply(text: string) {
  if (/^send +email[.!]*$/i.test(text)) return;
  const choice = mailDecision(text);
  // A change of mind can withdraw a proposal, never expand permission.
  const change = text.replace(
    /^(?:actually|on second thought|wait|no)[,.!]? +/i,
    "",
  );
  if (
    choice === "discard" ||
    (change !== text && mailDecision(change) === "discard") ||
    /^(?:(?:please )?don['’]?t|i(?:['’]ve)? changed my mind|let['’]s not|scratch that|wait|not (?:now|yet))[.!]*$/i.test(
      change,
    )
  )
    return "no";
  if (
    choice === "send" ||
    /^(?:yes|sure|yep|yeah|okay),? please send (?:it|this)[.!]*$/i.test(text)
  )
    return "yes";
}

// A like reaches this function only after the native provider event has
// been verified and durably recorded. A matching text glyph is insufficient.
function signed(
  db: DB,
  m: Message | undefined,
  text: string,
  ctx: Context,
  when: number,
  like?: string,
) {
  if (
    !m ||
    ctx.by !== "photon" ||
    m.id !== ctx.photonId ||
    !providerId.test(m.id) ||
    !timestamp.safeParse(m.at).success ||
    !timestamp.safeParse(ctx.sentAt).success ||
    !matchesInbound(db, text, ctx) ||
    db.messages.some((row) => row.providerId === m.id)
  )
    return false;
  const received = Date.parse(m.at),
    sent = Date.parse(ctx.sentAt!);
  if (!(when - ttl < sent && sent <= received && received <= when))
    return false;
  if (like === undefined)
    return !m.privateKind && !m.reactionTo && !m.reactionSource;
  return (
    text === "👍" &&
    m.privateKind === "reaction" &&
    m.reactionTo === like &&
    (m.reactionSource === "webhook" || m.reactionSource === "poll") &&
    db.messages.filter((row) => row.reactionTo === like).length === 1
  );
}

function anotherDecision(db: DB, now: number) {
  const calendar = (
    db as DB & { calReservations?: { draft?: { when: number } } }
  ).calReservations?.draft;
  const mail = mailbox().draft;
  const web = current();
  return !!(
    db.careDialog ||
    db.runs.some((run) => !run.endedAt) ||
    db.approvals.some((item) => item.status === "pending") ||
    (calendar && !(calendar.when + ttl <= now)) ||
    (mail && !(mail.createdAt + ttl <= now)) ||
    fs.existsSync(path.join(config.dataDir, "mailbox.json.lock")) ||
    (web && active(web.status)) ||
    db.messages.some(
      (row) =>
        row.channel === "photon" &&
        row.direction === "out" &&
        ((row.callbackOffer &&
          !row.callbackOffer.closedAt &&
          row.callbackOffer.expiresAt > now) ||
          (row.phoneOffer &&
            !row.phoneOffer.answeredAt &&
            now - Date.parse(row.at) < 3600000)),
    )
  );
}

function currentDraft(db: DB, state: State, now: number) {
  const draft = state.draft,
    sender = testInbox(),
    phone = pairedPhone(db);
  if (
    !phone ||
    !draft ||
    sender?.mode !== "primitive" ||
    !Number.isSafeInteger(draft.created) ||
    !(draft.created <= now && now < draft.created + ttl) ||
    !/^[a-f0-9]{6}$/.test(draft.code) ||
    !z.uuid().safeParse(draft.id).success ||
    typeof draft.body !== "string" ||
    !draft.body ||
    draft.body.length > 1000
  )
    return;
  const from = sender.address;
  let details: ReturnType<typeof proposal>;
  if (draft.kind === "explicit") {
    if (
      !directEnabled() ||
      !z.email().max(254).safeParse(draft.to).success ||
      draft.to.toLowerCase() === from ||
      !validContent(draft)
    )
      return;
    details = proposal(phone, from, draft);
  } else {
    if (
      (draft.kind !== undefined && draft.kind !== "contact") ||
      typeof draft.alias !== "string" ||
      invalidBody.test(draft.body)
    )
      return;
    const recipient = contacts()?.get(draft.alias.toLowerCase());
    if (
      !recipient ||
      recipient.alias !== draft.alias ||
      recipient.address.toLowerCase() === from
    )
      return;
    details = proposal(phone, from, { ...recipient, body: draft.body });
  }
  if (details.fingerprint !== draft.binding) return;
  const records = state.recent.filter((r) => r.code === draft.code);
  if (
    records.length !== 1 ||
    records[0].submitted ||
    records[0].at !== draft.created
  )
    return;
  return { ...details, draft, record: records[0] };
}

type Review = NonNullable<ReturnType<typeof currentDraft>>;

// Reconstruct the exact preview and verify its originating signed request,
// provider acceptance, uniqueness, ordering and scope even after restart.
function acceptedParent(
  db: DB,
  review: Review,
  answer?: Message,
  like?: string,
  allowInterveningTexts = false,
) {
  const { draft, shown: expected, record } = review;
  const thread = db.messages.filter((m) => m.channel === "photon");
  // A legacy confirmation or a withdrawal may identify the proposal even
  // with intervening texts. It must still be the latest outbound question.
  const m = allowInterveningTexts
    ? thread.findLast((row) => row.direction === "out")
    : thread.at(answer ? -2 : -1);
  if (
    !m ||
    m.direction !== "out" ||
    !m.replyTo ||
    !m.providerId ||
    !providerId.test(m.providerId) ||
    !m.id ||
    !timestamp.safeParse(m.at).success ||
    m.mocked !== false ||
    m.failed ||
    m.notification ||
    m.privateKind ||
    m.phoneOffer ||
    m.callbackOffer ||
    hash(m.replyTo) !== draft.source ||
    m.text !== expected ||
    db.messages.some(
      (row) =>
        row.id === m.providerId ||
        (row !== m &&
          (row.providerId === m.providerId ||
            row.id === m.id ||
            row.replyTo === m.replyTo)) ||
        (row.reactionTo === m.providerId && row !== answer),
    )
  )
    return;
  const shown = Date.parse(m.at);
  if (!(draft.created <= shown && shown <= Date.now())) return;
  if (
    answer &&
    (thread.at(-1) !== answer ||
      !(shown <= Date.parse(answer.photonOrigin?.sentAt ?? "")) ||
      (like !== undefined && like !== m.providerId))
  )
    return;
  const source = thread[thread.indexOf(m) - 1];
  if (
    !source ||
    source.id !== m.replyTo ||
    hash(source.id, source.text, source.photonOrigin?.sentAt ?? "") !==
      draft.requestHash ||
    !signed(
      db,
      source,
      source.text,
      {
        by: "photon",
        photonId: source.id,
        sentAt: source.photonOrigin?.sentAt,
      },
      draft.created,
    ) ||
    record.request !==
      hash(draft.binding, String(Date.parse(source.photonOrigin!.sentAt)))
  )
    return;
  if (draft.kind === "explicit") {
    if (
      !matchesRequest(source.text, draft, {
        by: "photon",
        sentAt: source.photonOrigin?.sentAt,
        photonId: source.id,
      }) ||
      Date.now() - Date.parse(source.photonOrigin!.sentAt) >= ttl
    )
      return;
  } else {
    const request = draftRequest(source.text);
    if (
      request?.name !== draft.alias.toLowerCase() ||
      request.body !== draft.body
    )
      return;
  }
  return m;
}

/** Read-only. Used by both the poller and webhook before recording a like. */
export function pendingContactParent(db: DB): Message | undefined {
  try {
    if (
      process.env.KUEBIKO_RICH_MESSAGES !== "1" ||
      fs.existsSync(path.join(config.dataDir, "contact-email.json.lock"))
    )
      return;
    const state = get<State>(config.dataDir, "contact-email.json");
    if (!state?.draft) return;
    const now = Date.now();
    const review = currentDraft(db, state, now);
    if (!review || anotherDecision(db, now)) return;
    return acceptedParent(db, review);
  } catch {
    return;
  }
}

function targetsDraft(
  db: DB,
  draft: Draft | undefined,
  ctx: Context,
  decline: boolean,
) {
  if (!draft) return false;
  const target = (m: Message) =>
    m.channel === "photon" &&
    m.direction === "out" &&
    !!m.replyTo &&
    hash(m.replyTo) === draft.source;
  const thread = db.messages.filter((m) => m.channel === "photon");
  const last = thread.at(-2);
  const before = thread.at(-3);
  // A second text can arrive while the earlier "yes" is still queued.
  // Only let the newer negative withdraw that immediately preceding answer.
  const withdrawing =
    decline &&
    before &&
    target(before) &&
    last?.direction === "in" &&
    shortReply(last.text) === "yes" &&
    signed(
      db,
      last,
      last.text,
      {
        by: "photon",
        photonId: last.id,
        sentAt: last.photonOrigin?.sentAt,
      },
      Date.now(),
    );
  return !!(
    withdrawing ||
    (last && target(last)) ||
    (ctx.parentMessageId &&
      db.messages.some(
        (m) => m.providerId === ctx.parentMessageId && target(m),
      ))
  );
}

const cancelPattern =
  /^(?:cancel|discard|delete) (?:the )?contact (?:email|draft)(?: draft)?[.!]?$/i;
const confirmationPattern = /^send to (.+) ([0-9a-f]{6})$/i;

function prepare(
  db: DB,
  state: State,
  text: string,
  ctx: Context,
  like?: string,
) {
  const reply = like === undefined ? shortReply(text) : "yes";
  const cancel = cancelPattern.test(text);
  const confirm = confirmationPattern.exec(text);
  const now = Date.now();
  const phone = pairedPhone(db);
  const input = db.messages.findLast((m) => m.channel === "photon");
  if (!phone || !input || !signed(db, input, text, ctx, now, like))
    return noMatch;

  const sent = Date.parse(ctx.sentAt!);
  const pending = currentDraft(db, state, now);
  if (state.draft && !pending) {
    delete state.draft;
    if (reply || confirm || cancel)
      return "The draft expired or its settings changed. Nothing sent.";
  }
  if (pending) {
    const { draft, to, title, record, from } = pending;
    if (sent < draft.created) return noMatch;
    if (draft.kind === "explicit" && cancel) return noMatch;
    if (cancel && ctx.parentMessageId === undefined) {
      delete state.draft;
      return "I discarded the contact email.";
    }
    if (!reply && !confirm && !cancel)
      return "There’s already an email draft waiting. I haven’t replaced it.";
    if (
      confirm &&
      (draft.kind === "explicit" ||
        confirm[1].toLowerCase() !== draft.alias.toLowerCase() ||
        confirm[2].toLowerCase() !== draft.code)
    )
      return noMatch;
    const parent = acceptedParent(
      db,
      pending,
      input,
      like,
      !!confirm || reply === "no",
    );
    if (
      !parent ||
      (ctx.parentMessageId !== undefined &&
        ctx.parentMessageId !== parent.providerId)
    )
      return noMatch;
    if (cancel || reply === "no") {
      delete state.draft;
      return draft.kind === "explicit"
        ? "I discarded the email."
        : "I discarded the email to " + draft.alias + ".";
    }
    if (anotherDecision(db, now)) {
      // A rejected approval must never become valid just because another
      // task closes before the same signed event is seen a second time.
      delete state.draft;
      return blocked;
    }
    // Persist the claim and erase the draft before releasing the writer.
    // Never re-enter submission, including after timeout or restart.
    let key;
    if (draft.kind === "explicit" && draft.mode === "direct") {
      const source = db.messages.find((row) => row.id === parent.replyTo);
      if (!source) return noMatch;
      key = claimDirected(source.id, source.text, to, draft.body, true);
      if (!key) {
        delete state.draft;
        return "I already saw this email request. I won’t send it twice.";
      }
    }
    record.submitted = messageKey(from, to, title, draft.body);
    record.at = now;
    delete state.draft;
    return { from, to, subject: title, body: draft.body, id: draft.id, key };
  }
  if (reply || cancel || confirm) return noMatch;
  const request = draftRequest(text);
  if (!request) return noMatch;
  const book = contacts();
  if (!book) return "Contact email is off.";
  const source = testInbox();
  if (source?.mode !== "primitive")
    return "I need a configured email sender before I can send contact mail.";
  const from = source.address;
  const recipient = book.get(request.name);
  if (!recipient || recipient.address.toLowerCase() === from)
    return "I couldn’t match that to a saved contact. Who should receive it?";
  const { body } = request;
  if (!body.trim() || body.length > 1000 || invalidBody.test(body))
    return "Please keep the message to one line of plain text, up to 1,000 characters.";
  return stage(
    db,
    state,
    input,
    now,
    { alias: recipient.alias, body },
    proposal(phone, from, { ...recipient, body }),
  );
}

function stage(
  db: DB,
  state: State,
  input: Message,
  now: number,
  content: Content,
  { from, to, title, fingerprint, shown }: ReturnType<typeof proposal>,
) {
  const sentAt = input.photonOrigin!.sentAt;
  const key = hash(fingerprint, String(Date.parse(sentAt)));
  const message = messageKey(from, to, title, content.body);
  if (state.recent.some((r) => r.request === key || r.submitted === message))
    return "I already saw this email request. I won’t send it twice.";
  if (anotherDecision(db, now)) return blocked;
  // Preserve the existing local code for old explicit confirmations. It is
  // not part of the displayed proposal or the ordinary consent path.
  let code: string;
  do {
    code = randomBytes(3).toString("hex");
  } while (state.recent.some((r) => r.code === code));
  state.recent.push({ code, at: now, request: key });
  state.draft = {
    id: randomUUID(),
    source: hash(input.id),
    requestHash: hash(input.id, input.text, sentAt),
    ...content,
    binding: fingerprint,
    created: now,
    code,
  };
  return shown;
}

// A receipt email must match a current verified appointment, including its
// destination. Its text is a fixed template, never supplied by a planner.
function validContent(mail: ExplicitEmail) {
  if (mail.mode === "reservation") {
    const receipt = mail.receiptId && reservationEmail(mail.receiptId);
    return (
      !!receipt &&
      receipt.to === mail.to &&
      receipt.subject === mail.subject &&
      receipt.body === mail.body
    );
  }
  return (
    (mail.mode === undefined || mail.mode === "direct") &&
    !mail.receiptId &&
    plainEmail(mail)
  );
}

function matchesRequest(text: string, mail: ExplicitEmail, ctx: Context) {
  if (mail.mode === "reservation") {
    const choice = bookingSelection(text, "email", ctx);
    return choice?.kind === "cal" && choice.booking.id === mail.receiptId;
  }
  if (mail.mode === "direct")
    return (
      mail.subject === subject && directedRequest(text, mail.to, mail.body)
    );
  return addressedTo(text, mail.to);
}

/** Only stages a caller-bound chat draft. Sending requires a separate signed reply or like. */
export function prepareDraftEmail(
  text: string,
  ctx: Context,
  to: string,
  subject: string,
  body: string,
  mode?: ExplicitEmail["mode"],
  receiptId?: string,
): string {
  if (ctx.by !== "photon")
    return "I need your paired phone to review this email.";
  if (!directEnabled()) return "Direct email is off. Nothing sent.";
  try {
    return update((db) =>
      change((state) => {
        const now = Date.now(),
          phone = pairedPhone(db),
          input = db.messages.findLast((m) => m.channel === "photon");
        if (
          !phone ||
          !input ||
          input.text !== text ||
          !signed(db, input, text, ctx, now)
        )
          return noMatch;
        const sender = testInbox();
        if (sender?.mode !== "primitive")
          return "I need a configured email sender before I can send this.";
        const from = sender.address;
        const mail: ExplicitEmail = {
          kind: "explicit",
          to,
          subject,
          body,
          mode,
          receiptId,
        };
        if (!matchesRequest(text, mail, ctx) || to.toLowerCase() === from)
          return "Which single email address should I use? Nothing sent.";
        if (!validContent(mail))
          return "I can only send a simple, plain-text email without links, attachments, payment details or secrets. Nothing sent.";
        if (
          mode === "direct" &&
          !claimDirected(input.id, text, to, body, false)
        )
          return "I already saw this email request. I won’t send it twice.";
        if (currentDraft(db, state, now))
          return "There’s already an email draft waiting. I haven’t replaced it.";
        return stage(db, state, input, now, mail, proposal(phone, from, mail));
      }),
    );
  } catch {
    return "I couldn’t safely check this draft. Nothing sent.";
  }
}

async function handle(
  text: string,
  ctx: Context,
  like?: string,
): Promise<string | undefined> {
  const list =
    /^(?:my contacts|(?:who|whom) can (?:i|you) email|(?:show|list)(?: me)? my contacts|who(?:'s| is) in my contacts)[.!?]?$/i.test(
      text,
    );
  const short = shortReply(text);
  if (
    !list &&
    !like &&
    !short &&
    !draftRequest(text) &&
    !cancelPattern.test(text) &&
    !confirmationPattern.test(text)
  )
    return;
  if (ctx.by !== "photon")
    return short ? undefined : "Use your paired phone for contact email.";
  try {
    if (list) {
      const db = read();
      if (
        !pairedPhone(db) ||
        !signed(
          db,
          db.messages.findLast((m) => m.channel === "photon"),
          text,
          ctx,
          Date.now(),
        )
      )
        return noMatch;
      const book = contacts();
      return book
        ? "I can email " +
            new Intl.ListFormat("en", { type: "disjunction" }).format(
              [...book.values()].map((c) => c.alias),
            ) +
            "."
        : "Contact email is off.";
    }
    if (
      short &&
      !targetsDraft(
        read(),
        get<State>(config.dataDir, "contact-email.json")?.draft,
        ctx,
        short === "no",
      )
    )
      return;
    // The provider ledger and contact state are checked together, with
    // synchronous changes only. No locks are held across the API call.
    const result = update((db) =>
      change((state) => prepare(db, state, text, ctx, like)),
    );
    if (typeof result === "string") return result;
    return submit(result);
  } catch {
    return "I couldn’t safely check the contact draft. Nothing sent.";
  }
}

export async function handleContactText(
  text: string,
  ctx: Context,
): Promise<string | undefined> {
  return handle(text.trim(), ctx);
}

export async function handleContactLike(
  parent: string,
  ctx: Context,
): Promise<string | undefined> {
  if (
    process.env.KUEBIKO_RICH_MESSAGES !== "1" ||
    ctx.by !== "photon" ||
    !providerId.test(parent) ||
    (ctx.parentMessageId !== undefined && ctx.parentMessageId !== parent)
  )
    return;
  return handle("👍", ctx, parent);
}
