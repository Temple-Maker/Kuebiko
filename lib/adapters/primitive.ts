// Primitive: the agent's own email inbox (receipts, confirmation codes, approvals by email).
// THIN ADAPTER, written from https://primitive.dev docs. Not run against a live key.
// Without PRIMITIVE_API_KEY (or with PRIMITIVE_MOCK=1) mail is only logged and stored.
import { config } from "../config";
import { read, update, id, now } from "../store";

const API = "https://api.primitive.dev/v1";

export async function sendEmail(subject: string, text: string, to = config.primitive.notifyTo): Promise<void> {
  const mocked = config.primitive.mock || !to || !config.primitive.from;
  update((db) => void db.messages.push({ id: id("msg"), channel: "email", direction: "out", text: `${subject}\n${text}`, at: now(), mocked }));
  if (mocked) {
    console.log(`[primitive:mock] to=${to || "(NOTIFY_EMAIL unset)"} ${subject}`);
    return;
  }
  const res = await fetch(`${API}/send-mail`, {
    method: "POST",
    headers: { Authorization: `Bearer ${config.primitive.apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: config.primitive.from, to, subject, body_text: text }),
  });
  if (!res.ok) console.error(`[primitive] send failed: HTTP ${res.status} ${await res.text()}`);
}

/** Shape of the `email.received` webhook payload we rely on. */
export type PrimitiveEvent = {
  event: string;
  email?: { headers?: { from?: string; subject?: string }; parsed?: { body_text?: string } };
};

export function recordInboundEmail(evt: PrimitiveEvent): string | undefined {
  if (evt.event !== "email.received") return undefined;
  const subject = evt.email?.headers?.subject ?? "";
  const body = evt.email?.parsed?.body_text ?? "";
  update((db) => void db.messages.push({ id: id("msg"), channel: "email", direction: "in", text: `${subject}\n${body}`, from: evt.email?.headers?.from, at: now() }));
  return body;
}

/** Agent tool helper: latest inbound emails (e.g. a one-time code a site just sent). */
export function latestInboundEmails(n = 3) {
  return read().messages.filter((m) => m.channel === "email" && m.direction === "in").slice(-n);
}
