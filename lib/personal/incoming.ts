import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { testInbox } from "../adapters/primitive";
import { verifiedMailRequest } from "../autonomy/mail";
import { config } from "../config";

type Context = { by: string; sentAt?: string; photonId?: string };
const digest = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const file = () => path.join(config.dataDir, "contact-inbox.json");
const id = z.string().trim().min(1).max(180);
const payload = z.object({
  event: z.literal("email.received"),
  id: id.optional(),
  email: z.object({
    id,
    received_at: z.iso.datetime({ offset: true }),
    smtp: z.object({ rcpt_to: z.tuple([z.string()]) }),
    headers: z.object({
      from: z.string().max(512),
      to: z.string().max(512).nullish(),
      subject: z.string().nullish(),
    }),
    parsed: z.object({
      status: z.literal("complete").optional(),
      body_text: z.string().nullish(),
      to_addresses: z.tuple([z.object({ address: z.string() })]).nullish(),
      cc: z.tuple([]).nullish(),
      bcc: z.tuple([]).nullish(),
    }),
    analysis: z
      .object({ sender: z.object({ authenticated: z.boolean() }).nullish() })
      .nullish(),
    auth: z
      .object({
        dmarc: z.string().nullish(),
        dmarcFromDomain: z.string().nullish(),
      })
      .nullish(),
  }),
});

// Use the operator's alias for display. Never trust an RFC 5322 display name,
// a reply-to address, a substring match or a provider-specific alias rewrite.
function address(header: string) {
  if (/[\p{Cc}\p{Cf}]/u.test(header)) return;
  const trimmed = header.trim();
  const named = /^(?:"[^"<>@]*"|[^@<>",;:]*)\s*<([^<>]+)>$/.exec(trimmed);
  return z
    .email()
    .safeParse(named?.[1] ?? trimmed)
    .data?.toLowerCase();
}

function bookFor(inbox: string) {
  const raw = process.env.KUEBIKO_CONTACTS;
  if (!raw) return;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return;
  }
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).length !== raw.split(":").length - 1
  )
    return;
  const contacts = new Map<string, string>();
  const names = new Set<string>();
  for (const [name, to] of Object.entries(value)) {
    if (
      !/^[\p{L}][\p{L}\p{M}\d'-]*(?: [\p{L}][\p{L}\p{M}\d'-]*)*$/u.test(name) ||
      name.length > 48 ||
      /\bsaying\b/i.test(name) ||
      names.has(name.toLowerCase()) ||
      typeof to !== "string" ||
      to.length > 254 ||
      !z.email().safeParse(to).success
    )
      return;
    names.add(name.toLowerCase());
    const key = digest(inbox, to.toLowerCase());
    if (contacts.has(key)) return;
    if (to.toLowerCase() !== inbox) contacts.set(key, name);
  }
  return contacts.size ? contacts : undefined;
}

// Reduce the payload before writing anything. Never retain raw MIME, HTML,
// addresses, attachment links, tracking URLs, or sender-supplied metadata.
function snippet(value: string | null | undefined, limit: number) {
  const plain = (value ?? "")
    .slice(0, 4096)
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[\p{Cc}\s]+/gu, " ")
    .replace(/<[^>]*>|[<>]/g, " ")
    .replace(/\S+/gu, (token) =>
      /(?:\/\/|www\.|mailto:|tel:|@|[.。][\p{L}]{2,}|(?:\d{1,3}\.){3}\d)/iu.test(
        token,
      )
        ? "[link hidden]"
        : token,
    )
    .replace(
      /\b(?:sk-|whsec_|prim_|ghp_|bearer )\S+|(?:\d[ ().+-]*){6,}/gi,
      "[hidden]",
    )
    .replace(/\s+/g, " ")
    .trim();
  return plain.length > limit ? plain.slice(0, limit - 1) + "…" : plain;
}

const hash = z.string().regex(/^[0-9a-f]{64}$/);
const item = z.object({
  sender: hash,
  at: z.number().int(),
  subject: z.string().max(80),
  body: z.string().max(320),
});
const store = z.object({
  messages: z.array(item).max(40),
  seen: z.array(hash).max(512),
});
function load(): z.infer<typeof store> {
  if (!fs.existsSync(file())) return { messages: [], seen: [] };
  return store.parse(JSON.parse(fs.readFileSync(file(), "utf8")));
}
function saveOnce(message: z.infer<typeof item>, keys: string[]) {
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const target = file(),
    lock = target + ".lock",
    temp = target + "." + randomUUID();
  fs.mkdirSync(lock, { mode: 0o700 });
  try {
    const data = load();
    if (keys.some((k) => data.seen.includes(k))) return false;
    data.seen = [...keys, ...data.seen].slice(0, 512);
    data.messages = [message, ...data.messages]
      .sort((a, b) => b.at - a.at)
      .slice(0, 40);
    fs.writeFileSync(temp, JSON.stringify(data), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    fs.renameSync(temp, target);
    return true;
  } finally {
    fs.rmSync(temp, { force: true });
    fs.rmdirSync(lock);
  }
}

// Called only after the route has verified the raw signature and endpoint.
// Storage failures must escape so Primitive can redeliver instead of losing mail.
export async function acceptContactEmail(event: unknown): Promise<boolean> {
  const dest = testInbox();
  if (dest?.mode !== "primitive") return false;
  const parsed = payload.safeParse(event).data;
  if (!parsed) return false;
  const {
    headers,
    smtp,
    analysis,
    auth,
    parsed: content,
    received_at,
  } = parsed.email;
  const from = address(headers.from);
  if (
    !from ||
    from === dest.address ||
    smtp.rcpt_to[0].toLowerCase() !== dest.address ||
    (headers.to != null && address(headers.to) !== dest.address) ||
    (content.to_addresses &&
      content.to_addresses[0].address.toLowerCase() !== dest.address) ||
    !(analysis?.sender?.authenticated ?? auth?.dmarc === "pass") ||
    (auth?.dmarcFromDomain != null &&
      auth.dmarcFromDomain.toLowerCase() !== from.split("@")[1]) ||
    (!content.body_text?.trim() && !headers.subject?.trim())
  )
    return false;
  const sender = digest(dest.address, from);
  if (!bookFor(dest.address)?.has(sender)) return false;
  const keys = [digest("mail", dest.address, parsed.email.id)];
  if (parsed.id) keys.push(digest("event", dest.address, parsed.id));
  const message = {
    sender,
    at: Date.parse(received_at),
    subject: snippet(headers.subject, 80),
    body: snippet(content.body_text, 320),
  };
  try {
    return saveOnce(message, keys);
  } catch {
    throw new Error("Contact inbox storage unavailable");
  }
}

const unavailable =
  "Contact inbox · Unavailable. Use a fresh request on your paired phone.";
const clarify =
  "Contact inbox · Ask for the contact inbox or a message number.";

// Terminal result for the phone only. Never append this result to model input.
export function handleInboxTool(
  text: string,
  context: Context,
  alias = "",
  selection = "",
): string {
  try {
    if (!verifiedMailRequest(text, context)) return unavailable;
    const dest = testInbox();
    const book = dest?.mode === "primitive" ? bookFor(dest.address) : undefined;
    if (!book) return "Contact inbox · Contact mail is off.";
    const words = text.toLowerCase();
    const named = [...book.values()]
      .map((n) => n.toLowerCase())
      .filter((n) =>
        new RegExp("(?:^|[^\\p{L}\\d])" + n + "(?:$|[^\\p{L}\\d])", "u").test(
          words,
        ),
      );
    // A planner may omit an alias. Never widen a named lookup to the whole
    // inbox, or silently choose between two names or overlapping aliases.
    const who = alias.toLowerCase() || named[0];
    if (
      /\b(?:do not|don['’]?t|never|cancel|ignore|send|forward|compose|draft|reply to)\b/i.test(
        text,
      ) ||
      !/\b(?:inbox|e-?mail(?:s|ed)?|messages?|wrote|write|written|replied|reply|responded|hear|heard|mail)\b/i.test(
        text,
      ) ||
      !/(?:^(?:my )?contact (?:inbox|e-?mails?|messages?|mail)\b|\b(?:did|has|have|any|what|show|list|read|open|view|check|tell|find|who|when)\b)/i.test(
        text,
      ) ||
      named.length > 1 ||
      (who ? named[0] !== who : !/\bcontacts?\b/.test(words))
    )
      return clarify;
    const index = selection === "latest" ? 1 : Number(selection);
    const number = /(?:e-?mail|message|mail|number|#) *(\d+)\b/i.exec(
      text,
    )?.[1];
    if (
      (number && number !== selection) ||
      (selection &&
        (!/\b(?:show|read|open|view|what|say)\b/i.test(text) ||
          (!number && selection !== "latest") ||
          !Number.isSafeInteger(index) ||
          index < 1))
    )
      return clarify;
    const messages = load().messages.filter(
      (m) =>
        book.has(m.sender) &&
        (!who || book.get(m.sender)!.toLowerCase() === who),
    );
    if (!messages.length) return "Contact inbox · No matching messages.";
    const label = (m: z.infer<typeof item>) =>
      book.get(m.sender) + " · " + (m.subject || "(no subject)");
    if (selection) {
      const m = messages[index - 1];
      return m
        ? "Contact inbox · " + label(m) + "\n" + (m.body || "(no plain text)")
        : "Contact inbox · I couldn’t find that message.";
    }
    return [
      "Contact inbox · " + messages.length + " received",
      ...messages.slice(0, 5).map((m, i) => i + 1 + ". " + label(m)),
    ].join("\n");
  } catch {
    return unavailable;
  }
}

export function handleInboxText(
  text: string,
  context: Context,
): string | undefined {
  // "Read the latest email" belongs to the test inbox. An explicit sender
  // identifies a contact instead, even when the planner is unavailable.
  const sender =
    /^(?:open|read|show|view)(?: me)? (?:the )?(?:latest |newest |last )?(?:contact )?(?:e-?mail|mail|message) from ([\p{L}\p{M}\d' -]{1,48})[.!?]?$/iu.exec(
      text,
    );
  if (sender) return handleInboxTool(text, context, sender[1], "latest");
  const list =
    /^(?:(?:show|check|list)(?: me)? )?(?:(?:the|my) )?contact (?:inbox|emails?|mail|messages?)[.!?]?$/i.test(
      text,
    );
  const read =
    /^(?:open|read|show|view)(?: me)? (?:the )?(latest |newest )?contact (?:email|mail|message)(?: (?:number |#)?(\d+))?[.!?]?$/i.exec(
      text,
    );
  if (!list && !read) return;
  return handleInboxTool(text, context, "", read ? read[2] || "latest" : "");
}
