import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { testInbox } from "../adapters/primitive";
import { config } from "../config";
import { read } from "../store";

const ttl = 5 * 60_000;
const subject = "A note from Florence";
const noMatch =
  "I couldn’t match that reply to a current contact draft. Nothing sent.";
const uncertain =
  "Delivery is unconfirmed. Check sent mail before drafting again. I won’t retry.";
const hash = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

type Contact = { alias: string; address: string };
type Draft = {
  id: string;
  code: string;
  alias: string;
  body: string;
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
function pairedPhone() {
  const { photonSpace: phone } = read();
  const { mock, projectId, spaceId, apiKey, webhookSecret } = config.photon;
  const line = process.env.PHOTON_SENDER_ID;
  if (
    mock ||
    !apiKey ||
    !webhookSecret ||
    !projectId ||
    !phone?.personId ||
    !phone.spaceId ||
    !phone.senderId ||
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

async function submit(from: string, to: string, body: string, id: string) {
  try {
    const response = await fetch("https://api.primitive.dev/v1/send-mail", {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: "Bearer " + config.primitive.apiKey,
        "Content-Type": "application/json",
        "Idempotency-Key": "kuebiko-contact-" + id,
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
    if (response.status === 403)
      return "Primitive declined this send. Check the workspace’s sending permissions.";
    if (!response.ok) return uncertain;
    const result = await response.json();
    const data = result?.data;
    if (result?.success !== true || !data?.id || data.idempotent_replay)
      return uncertain;
    const status = data.delivery_status ?? data.status;
    if (
      data.rejected?.length ||
      ["failed", "bounced", "gate_denied", "agent_failed"].includes(status)
    )
      return "Primitive reported that the email failed. I won’t retry.";
    if (status === "delivered")
      return "Primitive confirmed delivery of your contact email.";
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

export async function handleContactText(
  text: string,
  context: { by: string; sentAt?: string },
): Promise<string | undefined> {
  const command = text.trim();
  const list = /^my contacts$/i.test(command);
  const cancel = /^cancel contact email$/i.test(command);
  const draft = /^email (.+?) saying ([\s\S]+)$/i.exec(command);
  const confirm = /^send to (.+) ([0-9a-f]{6})$/i.exec(command);
  if (!list && !cancel && !draft && !confirm) return;
  if (context.by !== "photon")
    return "Use your paired phone for contact email.";
  const sent = Date.parse(context.sentAt || "");
  const now = Date.now();
  if (!(sent <= now && now - sent < ttl)) return noMatch;

  try {
    const book = contacts();
    const phone = pairedPhone();
    if (list) {
      if (!phone) return "Use your paired phone for contacts.";
      return book
        ? "Contacts: " + [...book.values()].map((c) => c.alias).join(", ")
        : "Contact email is off.";
    }
    const source = testInbox();
    const from = source?.mode === "primitive" ? source.address : undefined;
    const result = change((state) => {
      if (!book || !phone || !from) {
        delete state.draft;
        return !book
          ? "Contact email is off."
          : "Contact email requires a paired phone and a configured Primitive sender.";
      }
      const binding = (recipient: Contact, body: string) =>
        hash(phone, from, recipient.alias, recipient.address, subject, body);
      const messageKey = (recipient: Contact, body: string) =>
        hash(from, recipient.address.toLowerCase(), subject, body);
      const pending = state.draft;
      if (pending) {
        const recipient = book.get(pending.alias.toLowerCase());
        if (
          !recipient ||
          !Number.isSafeInteger(pending.created) ||
          now < pending.created ||
          now - pending.created >= ttl ||
          binding(recipient, pending.body) !== pending.binding
        ) {
          delete state.draft;
          return "The contact draft expired or its settings changed. Nothing sent.";
        }
        if (sent < pending.created) return noMatch;
        if (cancel) {
          delete state.draft;
          return "I discarded the contact email.";
        }
        if (confirm) {
          if (
            confirm[1].toLowerCase() !== pending.alias.toLowerCase() ||
            confirm[2].toLowerCase() !== pending.code
          )
            return noMatch;
          const record = state.recent.find((r) => r.code === pending.code);
          if (!record || record.submitted) return noMatch;
          record.submitted = messageKey(recipient, pending.body);
          record.at = now;
          delete state.draft;
          return {
            from,
            to: recipient.address,
            body: pending.body,
            id: pending.id,
          };
        }
        return "A contact draft is waiting. Reply “cancel contact email” before replacing it.";
      }
      if (!draft) return noMatch;
      const recipient = book.get(draft[1].toLowerCase());
      if (!recipient)
        return "That name isn’t in your contacts. Ask for “my contacts”.";
      const body = draft[2].trim();
      if (
        !body ||
        body.length > 1000 ||
        /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(body)
      )
        return "Use a single line of plain text up to 1,000 characters.";
      const fingerprint = binding(recipient, body);
      const request = hash(fingerprint, String(sent));
      const message = messageKey(recipient, body);
      if (
        state.recent.some(
          (r) => r.request === request || r.submitted === message,
        )
      )
        return "I already saw this contact email. Check sent mail before drafting again.";
      let code: string;
      do {
        code = randomBytes(3).toString("hex");
      } while (state.recent.some((r) => r.code === code));
      state.recent.push({ code, at: now, request });
      state.draft = {
        id: randomUUID(),
        alias: recipient.alias,
        body,
        binding: fingerprint,
        created: now,
        code,
      };
      return `To: ${recipient.alias} <${recipient.address}>\nSubject: ${subject}\n\n${body}\n\nTo send within five minutes, reply “send to ${recipient.alias} ${code}”. To discard, reply “cancel contact email”.`;
    });
    if (typeof result === "string") return result;
    return submit(result.from, result.to, result.body, result.id);
  } catch {
    return "I couldn’t safely check the contact draft. Nothing sent.";
  }
}
