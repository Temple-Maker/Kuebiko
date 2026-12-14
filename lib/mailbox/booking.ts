import { assess } from "../agent/feedback";
import { booking } from "../care/types";
import type { Context } from "../autonomy/state";
import { verifiedMailRequest } from "../autonomy/mail";
import {
  savedReservations,
  type SavedReservation,
} from "../personal/confirmed";
import { read } from "../store";

// Recreate the message at confirmation time. A new appointment, scenario or
// changed receipt invalidates a preview instead of silently changing its text.
export function latestBooking() {
  const db = read();
  if (db.careDialog?.stage === "slot" || db.careDialog?.stage === "task")
    return;
  const run = db.runs.findLast(
    (r) =>
      r.userId === "me" &&
      r.choreId === booking &&
      (r.scenario ?? 0) === (db.scenarios.me ?? 0),
  );
  if (!run?.endedAt || !run.careReceipt?.slot || run.cancelRequested) return;
  const approvals = db.approvals.filter((a) => a.runId === run.id);
  const { ref, slot, at } = run.careReceipt;
  if (
    !assess(run, approvals).outcomeVerified ||
    !(
      Date.parse(approvals[0].usedAt!) <= Date.parse(at) &&
      Date.parse(at) <= Date.parse(run.endedAt)
    ) ||
    !/^APT-[A-F0-9]{10}$/.test(ref) ||
    !/^(Mon|Tue|Wed|Thu|Fri), [A-Z][a-z]{2} \d{1,2} at (9:30 AM|2:30 PM) Pacific$/.test(
      slot.label,
    )
  )
    return;
  return {
    run,
    body: `Bright Steps test appointment confirmed for ${slot.label}. Reference ${ref}. No fee.`,
  };
}

type Purpose = "email" | "export";
type Choice = { source?: "cal" | "test"; index?: number };
type Selection =
  | { kind: "test" }
  | { kind: "cal"; booking: SavedReservation }
  | { kind: "question"; text: string };

function choice(value: string | undefined, index?: string): Choice {
  return {
    source: value
      ? /^(?:test|bright steps)/i.test(value)
        ? "test"
        : "cal"
      : undefined,
    index: index ? Number(index) : undefined,
  };
}

function bookingRequest(text: string, purpose: Purpose) {
  const prompt = text
    .trim()
    .replace(/ +/g, " ")
    .replace(/^(?:(?:can|could|would|will) you )?(?:please )?/i, "")
    .replace(/(?:,? please)?[.!?]?$/i, "");
  if (purpose === "email") {
    const match =
      /^(?:e-?mail|mail)(?: me)? (?:my |the |a copy of (?:my |the )?)?(?:latest |last )?(?:(cal(?:\.com)?|real|test|bright steps(?: test)?) )?(?:(?:booking|appointment|visit|meeting|reservation)(?: #?(\d{1,3}))? )?(?:confirmation|receipt)$/i.exec(
        prompt,
      );
    if (match) return choice(match[1], match[2]);
  } else {
    const match =
      /^(add|save|put|export) (?:(?:my|this|that|the) )?(?:(cal(?:\.com)?|real|test|bright steps(?: test)?) )?(?:booking|appointment|visit|meeting|reservation)(?: #?(\d{1,3}))?( (?:to|on|in) (?:my |the )?calendar)?$/i.exec(
        prompt,
      );
    if (match && (match[4] || match[1].toLowerCase() === "export"))
      return choice(match[2], match[3]);
  }
}

function select(request: Choice, purpose: Purpose): Selection {
  let test = false;
  try {
    test = !!latestBooking();
  } catch {
    /* A corrupt receipt is not a choice. */
  }
  const all = savedReservations();
  if (!request.source && all.length && test)
    return {
      kind: "question",
      text:
        "Which booking should I " +
        purpose +
        "? Cal.com or the Bright Steps test appointment?",
    };
  if (request.source === "test" || (!request.source && !all.length))
    return request.index
      ? {
          kind: "question",
          text: "I can only use the latest Bright Steps test appointment.",
        }
      : { kind: "test" };

  const future = all.filter((row) => row.start >= Date.now());
  const options = future.length ? future : all.slice(-1);
  if (!options.length)
    return {
      kind: "question",
      text: "I couldn’t verify a saved Cal.com booking. Check your provider’s confirmation.",
    };
  const selected = options[(request.index ?? 1) - 1];
  if (!selected || (request.index === undefined && options.length > 1)) {
    return {
      kind: "question",
      text: [
        "Which Cal.com booking should I " + purpose + "?",
        ...options
          .slice(0, 10)
          .map((item, i) => i + 1 + ". " + item.alias + " · " + item.label),
        "Choose a booking number.",
      ].join("\n"),
    };
  }
  return { kind: "cal", booking: selected };
}

// A short choice is only meaningful immediately after our own matching
// question. Recreate the choices so an old number cannot select a new time.
export function bookingSelection(
  text: string,
  purpose: Purpose,
  ctx?: Context,
): Selection | undefined {
  const request = bookingRequest(text, purpose);
  if (request) return select(request, purpose);
  const answer =
    /^(?:the )?(?:(cal(?:\.com)?|real|test|bright steps(?: test)?)(?: (?:one|appointment|booking))?|(?:number |#)?(\d{1,2}))(?:,? please)?[.!]?$/i.exec(
      text,
    );
  if (!answer || !ctx || !["photon", "web"].includes(ctx.by)) return;
  const phone = ctx.by === "photon";
  const thread = read().messages.filter(
    (row) => row.channel === (phone ? "photon" : "console"),
  );
  const index = phone
    ? thread.findIndex((row) => row.id === ctx.photonId)
    : thread.length - 1;
  if (index < 2) return;
  const source = thread[index - 2],
    prompt = thread[index - 1],
    reply = thread[index];
  if (
    source.direction !== "in" ||
    prompt.direction !== "out" ||
    reply.direction !== "in" ||
    reply.text !== text ||
    [source, prompt, reply].some(
      (row) => row.failed || row.mocked || row.notification || row.privateKind,
    )
  )
    return;
  const sent = Date.parse(source.at),
    asked = Date.parse(prompt.at),
    answered = Date.parse(reply.at);
  if (
    !(
      Date.now() - sent < 300_000 &&
      sent <= asked &&
      asked <= answered &&
      answered <= Date.now()
    )
  )
    return;
  if (
    phone &&
    (!prompt.providerId ||
      prompt.mocked !== false ||
      prompt.replyTo !== source.id ||
      (ctx.parentMessageId !== undefined &&
        ctx.parentMessageId !== prompt.providerId) ||
      !verifiedMailRequest(text, ctx) ||
      !verifiedMailRequest(source.text, {
        by: "photon",
        photonId: source.id,
        sentAt: source.photonOrigin?.sentAt,
      }) ||
      !(Date.parse(ctx.sentAt ?? "") >= asked))
  )
    return;
  const previous = bookingRequest(source.text, purpose);
  if (
    !previous &&
    !/^(?:the )?(?:cal(?:\.com)?|real)(?: (?:one|appointment|booking))?(?:,? please)?[.!]?$/i.test(
      source.text,
    )
  )
    return;
  const offered = select(previous ?? { source: "cal" }, purpose);
  if (offered.kind !== "question" || offered.text !== prompt.text) return;
  const numbered = prompt.text.startsWith("Which Cal.com booking");
  if (!numbered && !prompt.text.startsWith("Which booking should I")) return;
  if (numbered !== !!answer[2]) return offered;
  if (numbered && (Number(answer[2]) < 1 || Number(answer[2]) > 10))
    return offered;
  return select(choice(answer[1] ?? "cal", answer[2]), purpose);
}

export function reservationEmail(id: string) {
  const booking = savedReservations().find((row) => row.id === id);
  if (!booking?.attendeeEmail) return;
  return {
    to: booking.attendeeEmail,
    subject: "Saved appointment confirmation",
    body:
      "Cal.com previously confirmed an appointment with " +
      booking.alias +
      " for " +
      booking.label +
      ". Check your original confirmation for changes or cancellations.",
  };
}
