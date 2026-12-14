import { config } from "../config";
import { pay, dispute } from "../accounts";
import { isCare } from "../care/types";
import { read } from "../store";
import { testInbox } from "../adapters/primitive";
import samples from "../family/mail.json";
import { mailbox, sameInbox } from "./state";
import { initTracing, observe } from "../tracing";

type SourceResult = "verified" | "unavailable" | "mismatch";
const host = "https://api.primitive.dev/v1/emails";
const validId = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(id);

// This runs on the host. Only a status crosses into the browser worker.
// Never use a URL or instruction found in a message.
export async function checkSource(
  chore: string,
  sessionId?: string,
): Promise<SourceResult | undefined> {
  const dest = testInbox();
  const field = isCare(chore) ? "people" : chore === pay ? "copay" : chore === dispute ? "duplicate" : undefined;
  if (dest?.mode !== "primitive" || !field) return;
  const id = { people: "family", copay: "bill", duplicate: "duplicate" }[field];
  const sample = samples.find((m) => m.id === id)!;
  const subject = "Kuebiko " + id;
  const matches = (s: typeof sample) =>
    s.id === sample.id && s.body === sample.body && s.subject === sample.subject &&
    s.from === sample.from && s.date === sample.date;

  // Handle transport failures inside the span. Even provider errors and
  // malformed responses can contain private request URLs or message bodies.
  const signal = AbortSignal.timeout(3800);
  async function get(url: string) {
    try {
      const response = await fetch(url, {
        signal, redirect: "error", cache: "no-store",
        headers: { Authorization: "Bearer " + config.primitive.apiKey },
      });
      if (!response.ok) return;
      const result = await response.json();
      if (result?.success === true && result.data != null) return result.data;
    } catch {
      return;
    }
  }

  try {
    const family = read().families.me;
    const fact = family?.facts[field];
    const sources = family?.sources.filter((m) => m.id === id);
    if (
      fact?.source !== id || fact.key !== field || fact.text !== sample.body ||
      (field === "copay" && fact.amountUsd !== Number(/\$(\d+(?:\.\d\d)?)/.exec(sample.body)?.[1])) ||
      sources?.length !== 1 || !matches(sources[0])
    ) return "mismatch";

    const inbox = mailbox().inbox.filter((m) => sameInbox(m, dest));
    const saved = inbox.filter((m) => m.id === id);
    if (!saved.length) return "unavailable";
    if (saved.length !== 1 || !matches(saved[0])) return "mismatch";
    const pinned = saved[0].providerEmailId;
    if (pinned !== undefined && (
      !validId(pinned) ||
      inbox.some((m) => m !== saved[0] && m.providerEmailId === pinned)
    )) return "mismatch";

    initTracing();
    return await observe(
      { name: "primitive.verify_source", type: "tool", sessionId },
      async (): Promise<SourceResult> => {
        let providerId = pinned;
        if (providerId === undefined) {
          // Legacy rows predate the signed ID. Never choose the first of
          // multiple deliveries or assume a full search page is exhaustive.
          const limit = 10;
          const query = new URLSearchParams({
            recipient: dest.address, search: subject, limit: String(limit),
          });
          const list = await get(host + "?" + query);
          if (!Array.isArray(list)) return "unavailable";
          const candidates = list.filter((m) =>
            m?.subject === subject && m.sender === dest.address && m.recipient === dest.address
          );
          if (list.length >= limit || candidates.length !== 1 || !validId(candidates[0].id))
            return "mismatch";
          providerId = candidates[0].id;
        }
        const live = await get(host + "/" + providerId);
        if (live === undefined) return "unavailable";
        return live.id === providerId && live.subject === subject &&
          live.sender === dest.address && live.recipient === dest.address &&
          live.from_verified === true && typeof live.parsed?.body_text === "string" &&
          live.parsed.body_text.trim() === JSON.stringify(sample)
          ? "verified" : "mismatch";
      },
    );
  } catch {
    return "unavailable";
  }
}
