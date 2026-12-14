import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { config } from "../config";
import samples from "../family/mail.json";
import { ingest, type Mail } from "../family/record";
import {
  changeMailbox,
  mailbox,
  sameInbox,
  type Destination,
  type Draft,
  type Outcome,
} from "../mailbox/state";
import { mailEvent } from "../mailbox/trace";
import { read } from "../store";

const managed =
  /^[a-z0-9][a-z0-9._+-]{0,63}@[a-z0-9][a-z0-9-]{0,62}\.primitive\.email$/i;
export function testInbox(): Destination | undefined {
  const { from, apiKey, webhookSecret, mock } = config.primitive;
  const address = from.toLowerCase();
  if (mock)
    return {
      mode: "local",
      address: managed.test(address) ? address : "pilot@kuebiko.example",
    };
  if (apiKey && webhookSecret && managed.test(address))
    return { mode: "primitive", address };
}

const incoming = z.object({
  event: z.literal("email.received"),
  email: z.object({
    id: z.string().min(1).max(160),
    received_at: z.string().refine((s) => Number.isFinite(Date.parse(s))),
    smtp: z.object({ rcpt_to: z.array(z.string()).length(1) }),
    headers: z.object({ from: z.string(), subject: z.string().max(180) }),
    parsed: z.object({ body_text: z.string().trim().min(1).max(4000) }),
    analysis: z
      .object({ sender: z.object({ authenticated: z.boolean() }).nullish() })
      .nullish(),
    auth: z.object({ dmarc: z.string().nullish() }).nullish(),
  }),
});
export type PrimitiveEvent = z.input<typeof incoming>;

// Both the signed webhook and the local loopback land here. Only a byte-matched
// fixture can change the family record. Free text never enters a planner.
export async function recordInboundEmail(event: unknown) {
  const dest = testInbox();
  const parsed = incoming.safeParse(event);
  if (!dest || !parsed.success) return "ignored";
  const { id, headers, received_at, smtp, analysis, auth } = parsed.data.email;
  const from = (/<([^<>]+)>$/.exec(headers.from)?.[1] || headers.from)
    .trim()
    .toLowerCase();
  const body = parsed.data.email.parsed.body_text;
  const fixture = samples.find(
    (m) => headers.subject === "Kuebiko " + m.id && body === JSON.stringify(m),
  );
  if (
    from !== dest.address ||
    smtp.rcpt_to[0].toLowerCase() !== dest.address ||
    (dest.mode === "primitive" &&
      !(analysis?.sender?.authenticated ?? auth?.dmarc === "pass"))
  ) {
    if (from === dest.address) await mailEvent("receive", dest.mode, "ignored");
    return "ignored";
  }

  const mail = fixture || {
    id,
    from,
    date: received_at,
    subject: headers.subject,
    body,
  };
  let sourceRunId: string | undefined;
  const result = changeMailbox((box) => {
    if (box.inbox.some((m) => m.id === mail.id && sameInbox(m, dest)))
      return "duplicate";
    // Keep the first delivery bound to the fixture, including on a later
    // resend of identical content. Do not backfill old rows from a replay.
    box.inbox.push({
      ...mail,
      ...dest,
      ...(fixture && dest.mode === "primitive" ? { providerEmailId: id } : {}),
    });
    const last = box.last;
    if (
      !fixture &&
      last &&
      sameInbox(last, dest) &&
      headers.subject === "Test note " + last.id.slice(0, 8) &&
      last.digest === createHash("sha256").update(body).digest("hex")
    ) {
      last.received = true;
      sourceRunId = last.sourceRunId;
    }
    return "ok";
  });
  // ingest has its own delivery ledger. A retry can finish an interrupted seed.
  if (fixture) await ingest(fixture);
  await mailEvent("receive", dest.mode, result, sourceRunId);
  return result;
}

export function inboxLetters(dest: Destination): Mail[] {
  const letters: Mail[] = mailbox()
    .inbox.filter((m) => sameInbox(m, dest))
    .map(({ id, from, date, subject, body }) => ({ id, from, date, subject, body }))
    .reverse();
  if (dest.mode === "local") {
    // npm run seed already persisted these fixture IDs in the family ledger.
    const { deliveries } = read();
    for (const id of deliveries.reverse()) {
      const sample = samples.find((m) => m.id === id);
      if (sample && !letters.some((l) => l.id === id)) letters.push(sample);
    }
  }
  return letters;
}

// Keep browser tool traces limited to source metadata from known fixtures.
export function latestInboundEmails(n = 3) {
  return (
    read()
      .families.me?.sources.slice(-n)
      .map((s) => ({
        subject: s.subject,
        date: s.date,
      })) || []
  );
}

// No caller-supplied recipient. Recheck the pinned destination at dispatch.
async function submit(
  dest: Destination,
  id: string,
  subject: string,
  body: string,
): Promise<Outcome> {
  const current = testInbox();
  if (!current || !sameInbox(current, dest)) return "failed";
  const from = current.address;
  if (current.mode === "local") {
    const result = await recordInboundEmail({
      event: "email.received",
      email: {
        id,
        received_at: new Date().toISOString(),
        smtp: { rcpt_to: [from] },
        headers: { from, subject },
        parsed: { body_text: body },
      },
    } satisfies PrimitiveEvent);
    return result === "ignored" ? "failed" : "local";
  }

  const response = await fetch("https://api.primitive.dev/v1/send-mail", {
    method: "POST",
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    headers: {
      Authorization: "Bearer " + config.primitive.apiKey,
      "Content-Type": "application/json",
      "Idempotency-Key": "kuebiko-" + id,
    },
    body: JSON.stringify({
      from,
      to: from,
      subject,
      body_text: body,
      wait: true,
      wait_timeout_ms: 4000,
    }),
  });
  if (!response.ok) return response.status < 500 ? "failed" : "unknown";
  const result = await response.json();
  const data = result?.data;
  if (result?.success !== true || !data?.id) return "unknown";
  const status = data.delivery_status ?? data.status;
  if (status === "delivered") return "delivered";
  if (["bounced", "gate_denied", "agent_failed", "failed"].includes(status))
    return "failed";
  if (
    ["queued", "submitted_to_agent", "deferred", "wait_timeout"].includes(
      status,
    )
  )
    return "accepted";
  return "unknown";
}

export function deliverDraft(draft: Draft) {
  return submit(draft, draft.id, draft.subject, draft.body);
}

export async function sendFixture(mail: Mail) {
  const dest = testInbox();
  if (
    dest?.mode !== "primitive" ||
    !samples.some((m) => JSON.stringify(m) === JSON.stringify(mail))
  )
    throw Error(
      "Use a dedicated managed Primitive test inbox and a synthetic fixture.",
    );
  const result = await submit(
    dest,
    randomUUID(),
    "Kuebiko " + mail.id,
    JSON.stringify(mail),
  );
  if (result !== "delivered" && result !== "accepted")
    throw Error("Primitive could not confirm the fixture submission.");
}
