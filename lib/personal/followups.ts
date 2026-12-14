// Candidate discovery is read-only. An owner's update can dismiss just the
// matching callback follow-up. Nothing here authorizes a submission or retry.
import { createHash } from "node:crypto";
import { existsSync, lstatSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { testInbox } from "../adapters/primitive";
import { consentQuestion } from "../autonomy/consent";
import {
  current,
  get,
  root,
  type Context,
  type Progress,
} from "../autonomy/state";
import { safeWebUrl } from "../autonomy/urls";
import { config } from "../config";
import { latestBooking } from "../mailbox/booking";
import { mailbox, sameInbox } from "../mailbox/state";
import { read, update, type DB, type Message } from "../store";
import { manualConfirmationStart, reservationSlot } from "./confirmed";
import { affirmative } from "./reservation";
import { canScheduleFromWeb, matchesInbound, pairing } from "./tasks";

type Candidate = { key: string; due: number; expires: number; body: string };
type Ledger = DB & {
  nudges?: {
    owner: string;
    entries: {
      key: string;
      at: number;
      state: "unconfirmed" | "accepted" | "dismissed";
      dismissedAt?: number;
    }[];
    dismissals: string[];
  };
  calReservations?: {
    claims: {
      slot: string;
      start?: number;
      uid?: string;
      approval: string;
      parentId?: string;
      canceled?: boolean;
      cancelled?: boolean;
    }[];
  };
  personal?: {
    tasks: {
      owner?: string;
      source?: string;
      createdAt: number;
      done?: boolean;
    }[];
  };
};
const minute = 60_000,
  hour = 60 * minute,
  day = 24 * hour;
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const key = (...parts: unknown[]) => digest(JSON.stringify(parts));

// One malformed optional record must not suppress independent reminders.
function optional<T>(load: () => T) {
  try {
    return load();
  } catch {
    return;
  }
}

function outbound(m: Message) {
  return (
    m.direction === "out" &&
    m.channel === "photon" &&
    !m.failed &&
    m.mocked === false &&
    !!m.providerId
  );
}

const iso = z.iso.datetime({ offset: true });
const photonId = /^[A-Za-z0-9_-]{1,180}$/;

// The browser and broker create separate, empty, exclusive claim files.
// Neither a preview nor a browser that stopped before the click has both.
function claimed(dir: string, name: string) {
  const file = lstatSync(join(dir, name), { throwIfNoEntry: false });
  return file?.isFile() && file.size === 0;
}

function accepted(db: DB, m: Message, replyTo?: string) {
  return (
    outbound(m) &&
    !!m.id &&
    photonId.test(m.providerId!) &&
    m.replyTo === replyTo &&
    !m.notification &&
    !m.phoneOffer &&
    !m.privateKind &&
    !db.messages.some(
      (row) =>
        row.id === m.providerId ||
        (row !== m && (row.id === m.id || row.providerId === m.providerId)),
    )
  );
}

// Only host-generated post-submit outcomes qualify. Never quote a page or
// treat a preflight question or a successful request as an unresolved one.
function unconfirmed(s: Progress) {
  if (s.question || s.phoneOffer || s.callbackOffer) return false;
  if (s.status === "uncertain")
    return [
      "I couldn’t verify whether the office received it. I won’t send a second request.",
      "I couldn’t verify the result. Check the site before trying again.",
      "I lost the browser after submitting. Check the site before trying again.",
    ].includes(s.detail);
  return (
    s.status === "failed" &&
    ([
      "The site rejected the request or flagged a field for correction.",
      "The site showed a submission error. Please check the form for details.",
      "The site asks for human verification. Please open the form yourself.",
      "The site flagged a required field. Please review the form.",
    ].includes(s.detail) ||
      /^The site (?:flagged|marked) (?:the (?:name|phone number|email address|comments)|SMS consent)(?: and (?:the (?:name|phone number|email address|comments)|SMS consent))?(?: as required)?\. Please (?:review|check) the form\.$/.test(
        s.detail,
      ))
  );
}

function callbackApproval(db: DB, preview: Message, reply: Message) {
  const sentAt = reply.photonOrigin?.sentAt;
  if (
    !sentAt ||
    !iso.safeParse(sentAt).success ||
    !photonId.test(reply.id) ||
    !iso.safeParse(reply.at).success ||
    !matchesInbound(db, reply.text, {
      by: "photon",
      photonId: reply.id,
      sentAt,
    }) ||
    db.messages.some((m) => m.providerId === reply.id)
  )
    return false;
  const start = db.messages.indexOf(preview),
    end = db.messages.indexOf(reply);
  if (start >= end) return false;
  const between = db.messages
    .slice(start + 1, end)
    .filter((m) => m.channel === "photon");
  if (reply.privateKind === "reaction") {
    return (
      reply.text === "👍" &&
      reply.reactionTo === preview.providerId &&
      (reply.reactionSource === "webhook" || reply.reactionSource === "poll") &&
      between.every(
        (m) =>
          Date.parse(preview.at) <= Date.parse(m.at) &&
          Date.parse(m.at) <= Date.parse(reply.at),
      ) &&
      db.messages.filter((m) => m.reactionTo === preview.providerId).length ===
        1
    );
  }
  // Text confirmations, unlike a native like, have no persisted parent ID.
  // The original callback broker accepts them only on the preceding offer.
  return (
    between.length === 0 &&
    !reply.privateKind &&
    !reply.reactionTo &&
    !reply.reactionSource &&
    /^(?:yes|yep|yeah|yup|sure|ok(?:ay)?|go ahead|please do|send it|sounds good|yes,? submit with sms consent|👍[🏻🏼🏽🏾🏿]?)(?:[, ]+please)?[.! ]*$/iu.test(
      reply.text,
    )
  );
}

type CallbackMarker = {
  at: string;
  err: boolean;
  confirmed: boolean;
  canceled?: boolean;
  cancelled?: boolean;
};

function callbackAttempt(db: Ledger, now: number, forRecap?: Message) {
  const marker = get<CallbackMarker>(config.dataDir, "clinic-callback.json");
  const recorded = marker && Date.parse(iso.parse(marker.at));
  const preview = db.messages.findLast((m) => m.callbackOffer);
  const offer = preview?.callbackOffer;
  const shown = preview ? Date.parse(preview.at) : -Infinity;
  if (recorded !== undefined && recorded > now) return;
  // Keep the existing operator-only path for receipts predating phone offers.
  const manual =
    marker?.err === true &&
    marker.confirmed === false &&
    !marker.canceled &&
    !marker.cancelled;
  if (!preview || !offer) {
    if (manual && recorded !== undefined)
      return { id: key("callback", recorded), at: recorded };
    return;
  }
  const owner = pairing(db);
  if (
    !owner ||
    owner !== offer.owner ||
    config.photon.mock !== false ||
    !config.photon.apiKey ||
    !config.photon.webhookSecret ||
    db.photonSpace?.personId === db.photonSpace?.senderId ||
    (db.nudges && db.nudges.owner !== owner)
  )
    return;
  // An operator record since this proposal wins, including a later resolution.
  // A newer offer supersedes earlier attempts. Never scan old web directories.
  const matching = recorded !== undefined && recorded >= shown;
  if (matching && !manual) return;
  const job = current();
  if (!job || job.meta.by !== "photon") return;
  // Only a recap can read a successful report. Never reopen it for a nudge
  // or attribute an earlier user update to a new success.
  const success = !!forRecap && job.status.status === "succeeded";
  if (!success && !unconfirmed(job.status)) return;
  const {
    dir,
    meta: { started },
    status: { at, host, detail },
  } = job;
  const { approvedBy, closedAt, expiresAt } = offer;
  if (
    !approvedBy ||
    !closedAt ||
    !z.uuid().safeParse(offer.id).success ||
    !iso.safeParse(preview.at).success ||
    ![at, started, closedAt, expiresAt].every(Number.isSafeInteger) ||
    !(
      shown <= closedAt &&
      closedAt <= started &&
      started < expiresAt &&
      started <= at &&
      at <= now &&
      now < at + 2 * day
    ) ||
    !safeWebUrl(offer.url) ||
    new URL(offer.url).hostname !== host ||
    preview.text !== consentQuestion(host) ||
    digest(preview.text) !== offer.promptHash ||
    !accepted(db, preview) ||
    db.messages.some(
      (m) =>
        m !== preview &&
        m.callbackOffer &&
        (m.callbackOffer.id === offer.id ||
          m.callbackOffer.approvedBy === approvedBy),
    )
  )
    return;

  // request.json is erased on completion. Link the current task to the
  // signed decision that launched it, never to an older successful approval.
  const report = db.messages.find((m) => m.id === job.meta.id + "-" + at);
  if (
    !report ||
    (forRecap && report !== forRecap) ||
    report.callbackOffer ||
    report.text !== detail ||
    !iso.safeParse(report.at).success ||
    !accepted(db, report) ||
    !(at <= Date.parse(report.at) && Date.parse(report.at) <= now)
  )
    return;
  const reply = db.messages
    .slice(0, db.messages.indexOf(report))
    .findLast(
      (m) =>
        m.channel === "photon" &&
        m.direction === "in" &&
        Date.parse(m.at) <= started,
    );
  if (
    !reply ||
    reply.id !== approvedBy ||
    !callbackApproval(db, preview, reply)
  )
    return;
  const sent = Date.parse(reply.photonOrigin!.sentAt);
  if (
    !(
      shown <= sent &&
      sent <= closedAt &&
      started - sent < 5 * minute &&
      sent <= Date.parse(reply.at) &&
      Date.parse(reply.at) <= started
    ) ||
    !claimed(root(), "consent-" + offer.id) ||
    !claimed(dir, "claimed") ||
    !claimed(dir, "notice-" + at) ||
    existsSync(join(dir, "stop")) ||
    existsSync(join(dir, "request.json"))
  )
    return;
  // Keep one identity even if the operator adds or updates a marker later.
  // The dispatcher hashes candidate keys on disk. Honor a dismissal or any
  // delivery attempt made by the older, timestamp-based implementation.
  if (
    matching &&
    db.nudges?.entries.some((e) => e.key === digest(key("callback", recorded)))
  )
    return;
  const id = key("callback", offer.id);
  if (success) return { id, at, report, owner };
  const reminder = digest(id);
  const entries = db.nudges?.entries.filter((e) => e.key === reminder) ?? [];
  if (entries.length > 1) return;
  return { id, at: matching ? recorded : at, report, owner, entry: entries[0] };
}

function unresolvedCallback(db: Ledger, now: number) {
  const attempt = callbackAttempt(db, now);
  const entry = attempt?.entry;
  if (entry?.state === "dismissed" || entry?.dismissedAt !== undefined) return;
  return attempt;
}

const callbackAcknowledgment =
  "Thanks for the update. I’ll stop following up about that callback.";

// Match a complete update, not a question, quote, conditional or reference
// to another call. A bare "they" needs a reply to this exact conversation.
function callbackUpdate(text: string, threaded: boolean) {
  if (text.length > 300 || /[\p{C}\p{Zl}\p{Zp}]/u.test(text)) return;
  const phrase = text
    .trim()
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/ +/g, " ")
    .replace(/[.!]$/, "")
    .replace(
      /^(?:hey |florence,? |just (?:an update|letting you know)[,:]? )/,
      "",
    )
    .replace(/,? (?:thanks|thank you)$/, "");
  if (
    /^(?:i|we) (?:(?:don't|do not) need|no longer need) (?:a|the|my|our|that|this) call[ -]?back(?: any ?more)?$/.test(
      phrase,
    )
  )
    return "withdrawn";
  if (
    /^(?:the|my) (?:office|clinic|doctor's office) (?:already |just |finally )?called (?:(?:me|us) )?back$/.test(
      phrase,
    ) ||
    /^(?:i|we) (?:already |just |finally )?(?:got|received) (?:a|the|my|our|that) call[ -]?back(?: from the (?:office|clinic))?$/.test(
      phrase,
    ) ||
    (threaded &&
      /^they (?:already |just |finally )?called (?:me |us )?back$/.test(phrase))
  )
    return "called";
}

export function handleCallbackUpdate(
  text: string,
  ctx: Context,
): string | undefined {
  const { sentAt, photonId: source } = ctx;
  // Photon can encode an unthreaded message with a null or absent parent.
  const parent = ctx.parentMessageId ?? undefined;
  if (
    ctx.by !== "photon" ||
    !source ||
    !photonId.test(source) ||
    !sentAt ||
    !iso.safeParse(sentAt).success ||
    !callbackUpdate(text, !!parent)
  )
    return;
  return optional(() =>
    update((db: Ledger) => {
      const now = Date.now(),
        sent = Date.parse(sentAt);
      const input = db.messages.findLast((m) => m.channel === "photon");
      if (
        !input ||
        input.id !== source ||
        input.privateKind ||
        input.reactionTo ||
        input.reactionSource ||
        !iso.safeParse(input.at).success ||
        !matchesInbound(db, text, ctx) ||
        db.messages.some((m) => m.providerId === source) ||
        !(
          sent <= Date.parse(input.at) &&
          Date.parse(input.at) <= now &&
          now - sent < 5 * minute
        )
      )
        return;
      const attempt = unresolvedCallback(db, now);
      if (
        !attempt?.report ||
        sent <= Date.parse(attempt.report.at) ||
        now >= attempt.at + 2 * day
      )
        return;
      const reminder = digest(attempt.id);
      if (parent !== undefined && parent !== attempt.report.providerId) {
        const nudge = db.messages.find((m) => m.id === "nudge_" + reminder);
        if (
          !attempt.entry ||
          !nudge ||
          !accepted(db, nudge) ||
          nudge.providerId !== parent ||
          !(Date.parse(nudge.at) <= sent)
        )
          return;
      }

      // Use the dispatcher's exact key under the same lock, preserving delivery
      // history and the original site outcome even if a marker is added later.
      const ledger = (db.nudges ??= {
        owner: attempt.owner,
        entries: [],
        dismissals: [],
      });
      const token = digest(source);
      if (ledger.dismissals.includes(token)) return;
      ledger.dismissals.push(token);
      if (attempt.entry) attempt.entry.dismissedAt = now;
      else ledger.entries.push({ key: reminder, at: now, state: "dismissed" });
      return callbackAcknowledgment;
    }),
  );
}

// A dismissed reminder alone says nothing about a call. Reconstruct only
// the signed update that closed this attempt and its accepted acknowledgment.
export function callbackHistory(db: Ledger, report: Message, asked: number) {
  const attempt = callbackAttempt(db, Date.now(), report);
  if (attempt?.report !== report) return;
  const entry = attempt.entry;
  const closed = entry?.state === "dismissed" ? entry.at : entry?.dismissedAt;
  const ledger = db.nudges;
  if (!ledger || !closed || !Number.isSafeInteger(closed) || closed > asked)
    return { update: undefined };
  const after = db.messages.slice(db.messages.indexOf(report) + 1);
  const replies = after.filter(
    (m) => m.text === callbackAcknowledgment && m.replyTo,
  );
  if (replies.length !== 1) return;
  const ack = replies[0];
  const source = after
    .slice(0, after.indexOf(ack))
    .find((m) => m.id === ack.replyTo);
  const sentAt = source?.photonOrigin?.sentAt;
  if (
    !source ||
    !photonId.test(source.id) ||
    source.privateKind ||
    source.reactionTo ||
    source.reactionSource ||
    !sentAt ||
    !iso.safeParse(sentAt).success ||
    !iso.safeParse(source.at).success ||
    !iso.safeParse(ack.at).success ||
    !matchesInbound(db, source.text, {
      by: "photon",
      photonId: source.id,
      sentAt,
    }) ||
    db.messages.some(
      (m) =>
        m.providerId === source.id || (m !== ack && m.replyTo === source.id),
    ) ||
    ack.callbackOffer ||
    !accepted(db, ack, source.id)
  )
    return;
  const token = digest(source.id);
  const sent = Date.parse(sentAt);
  if (
    ledger.dismissals.filter((d) => d === token).length !== 1 ||
    !(
      Date.parse(report.at) < sent &&
      sent <= Date.parse(source.at) &&
      Date.parse(source.at) <= closed &&
      closed - sent < 5 * minute &&
      closed <= Date.parse(ack.at) &&
      Date.parse(ack.at) <= asked
    )
  )
    return;
  // The dedicated acknowledgment is emitted only after checking the exact
  // parent for short answers such as “They called me back.”
  const update = callbackUpdate(source.text, true);
  if (update) return { update, parent: ack.providerId };
}

// Older code-based approvals predate parent IDs. Short replies and tapbacks
// must follow the exact review recorded on the successful claim.
function reservationApproval(
  db: DB,
  reply: Message,
  preview: Message | undefined,
  parentId?: string,
) {
  const plain =
    reply.privateKind === undefined && reply.reactionTo === undefined;
  if (plain && /^confirm reservation [a-f0-9]{6}$/i.test(reply.text))
    return true;
  if (
    !preview ||
    !reply.photonOrigin ||
    typeof parentId !== "string" ||
    !parentId.trim()
  )
    return false;
  const yes = plain && affirmative(reply.text);
  const like =
    reply.privateKind === "reaction" &&
    reply.text === "👍" &&
    reply.reactionTo === parentId;
  if (!yes && !like) return false;

  const shown = Date.parse(preview.at);
  return (
    outbound(preview) &&
    !preview.privateKind &&
    !preview.notification &&
    preview.providerId === parentId &&
    preview.text.startsWith("Review a real booking with ") &&
    shown <= Date.parse(reply.at) &&
    shown <= Date.parse(reply.photonOrigin.sentAt) &&
    !db.messages.some(
      (m) => m.id === parentId || (m !== preview && m.providerId === parentId),
    )
  );
}

export function proactiveCandidates(): Candidate[] {
  const db: Ledger = read();
  const now = Date.now();
  const result = new Map<string, Candidate>();
  function add(id: string, due: number, expires: number, body: string) {
    if (
      Number.isSafeInteger(due) &&
      Number.isSafeInteger(expires) &&
      due < expires &&
      now < expires
    )
      result.set(id, { key: id, due, expires, body });
  }
  function meeting(start: number) {
    if (start % minute !== 0 || start > 8_640_000_000_000_000) return;
    add(
      key("meeting", start),
      start - hour,
      start,
      "Your meeting starts within the hour. Check your calendar for any changes.",
    );
  }

  // This operator-saved receipt and the live phone ledger can refer to the
  // same event. Never use a simulated clinic run as calendar evidence.
  const manual = optional(manualConfirmationStart);
  if (manual) meeting(manual);
  optional(() => {
    const callback = unresolvedCallback(db, now);
    if (callback)
      add(
        callback.id,
        callback.at + 4 * hour,
        callback.at + 2 * day,
        "I couldn’t confirm whether the office got your callback request. I haven’t submitted it again.",
      );
  });

  const owner = pairing(db);
  if (!owner || config.photon.mock) return [...result.values()];
  const inbound = (m: Message) =>
    !!m.photonOrigin &&
    Date.parse(m.at) <= now &&
    Date.parse(m.photonOrigin.sentAt) <= now + 5000 &&
    matchesInbound(db, m.text, {
      by: "photon",
      photonId: m.id,
      sentAt: m.photonOrigin.sentAt,
    });
  const fromPhone = (id: string) =>
    db.messages.some((m) => m.id === id && inbound(m));

  optional(() => {
    const event = JSON.parse(process.env.KUEBIKO_CAL_EVENT || "{}");
    if (!Number.isSafeInteger(event.eventTypeId) || event.eventTypeId < 1)
      return;
    const claims = db.calReservations?.claims;
    if (!claims?.length) return;
    const thread = db.messages.filter((m) => m.channel === "photon");
    for (const claim of claims) {
      const { start, uid } = claim;
      if (
        !start ||
        start <= now ||
        !uid ||
        !/^[a-zA-Z0-9_-]{1,128}$/.test(uid) ||
        claim.canceled ||
        claim.cancelled ||
        claim.slot !== reservationSlot(event.eventTypeId, start)
      )
        continue;
      const index = thread.findIndex(
        (m) => m.direction === "in" && key(m.id) === claim.approval,
      );
      if (
        index >= 0 &&
        inbound(thread[index]) &&
        reservationApproval(
          db,
          thread[index],
          thread[index - 1],
          claim.parentId,
        )
      )
        meeting(start);
    }
  });

  optional(() => {
    const dest = testInbox();
    const { draft, last } = mailbox();
    const item = draft ?? last;
    if (!dest || !item || !sameInbox(dest, item)) return;
    const subject = "Test note " + item.id.slice(0, 8);
    const header =
      (dest.mode === "local" ? "Local only" : "Primitive") +
      " · To " +
      dest.address +
      " · " +
      subject;
    const previews = db.messages.filter(
      (m) => outbound(m) && m.text.startsWith(header + "\n"),
    );
    const preview = previews[0];
    if (
      previews.length !== 1 ||
      !preview.replyTo ||
      !fromPhone(preview.replyTo)
    )
      return;
    const shown = Date.parse(preview.at);
    const body = /^“(.+)”$/.exec(preview.text.split("\n")[1])?.[1];
    if (!body || !(shown <= now)) return;
    if (item.sourceRunId) {
      const current = latestBooking();
      if (current?.run.id !== item.sourceRunId || current.body !== body) return;
    }
    if (draft) {
      if (
        draft.channel !== "photon" ||
        draft.body !== body ||
        draft.subject !== subject ||
        !(draft.createdAt <= shown)
      )
        return;
      add(
        key("draft", draft.id),
        draft.createdAt + 3 * minute,
        draft.createdAt + 5 * minute - 15_000,
        "Your test email draft expires soon. I’ll leave it unsent unless you confirm the draft.",
      );
      return;
    }
    // Older outcomes have no channel or timestamp. Only use a unique
    // confirmation of this exact phone preview as the time of submission.
    if (
      !last ||
      last.received ||
      last.digest !== digest(body) ||
      (last.status !== "failed" && last.status !== "unknown")
    )
      return;
    const confirmations = db.messages
      .slice(db.messages.indexOf(preview) + 1)
      .filter(
        (m) =>
          (last.approvalDigest === undefined
            ? m.text === "send email"
            : digest(m.id) === last.approvalDigest) &&
          inbound(m) &&
          Date.parse(m.at) >= shown &&
          Date.parse(m.at) < shown + 5 * minute,
      );
    if (confirmations.length !== 1) return;
    const at = Date.parse(confirmations[0].at);
    add(
      key("delivery", last.id),
      at + 15 * minute,
      at + day,
      last.status === "failed"
        ? "Your test email didn’t go through. I won’t resend it."
        : "I still can’t confirm your test email arrived. Check your test inbox before trying again. I won’t resend it.",
    );
  });

  optional(() => {
    const state = get<{
      draft?: {
        id: string;
        code: string;
        created: number;
        binding: string;
        alias: string;
        body: string;
      };
      recent: { code: string; submitted?: string }[];
    }>(config.dataDir, "contact-email.json");
    const d = state?.draft,
      from = testInbox(),
      pin = db.photonSpace!;
    if (
      !d ||
      from?.mode !== "primitive" ||
      !(d.created <= now) ||
      !state.recent.some((r) => r.code === d.code && !r.submitted)
    )
      return;
    const address = JSON.parse(process.env.KUEBIKO_CONTACTS || "{}")[d.alias];
    const phone = key(
      config.photon.projectId,
      pin.personId,
      pin.spaceId,
      pin.senderId,
    );
    if (
      !address ||
      d.binding !==
        key(
          phone,
          from.address,
          d.alias,
          address,
          "A note from Florence",
          d.body,
        )
    )
      return;
    add(
      key("contact-draft", d.id),
      d.created + 3 * minute,
      d.created + 5 * minute - 15_000,
      "I haven’t sent the email to your contact. The draft expires soon.",
    );
  });

  optional(() => {
    const job = current();
    if (!job || job.meta.by !== "photon" || job.status.status !== "needs_input")
      return;
    const {
      dir,
      meta,
      status: { at, question },
    } = job;
    if (
      !question ||
      !/^(?:site|[a-f0-9-]{36})$/.test(question) ||
      !(meta.started <= at && at <= now) ||
      ["stop", "claimed", "answer-" + question].some((name) =>
        existsSync(join(dir, name)),
      )
    )
      return;
    const end = meta.started + (question === "site" ? 5 : 12) * minute;
    add(
      key("web", meta.id),
      at + 3 * minute,
      end - 15_000,
      "I still need your answer to my earlier question before I can continue on the website.",
    );
  });

  optional(() => {
    const pending = db.approvals.filter(
      (a) => a.status === "pending" && !a.used && !a.usedAt && !a.decidedAt,
    );
    if (pending.length !== 1) return;
    const [a] = pending;
    const run = db.runs.find((r) => r.id === a.runId);
    if (
      !run ||
      run.userId !== "me" ||
      run.status !== "waiting_approval" ||
      run.endedAt ||
      run.cancelRequested ||
      run.receipt ||
      run.careReceipt ||
      (run.scenario ?? 0) !== (db.scenarios.me ?? 0) ||
      !run.photonRequestIds?.length ||
      !run.photonRequestIds.every(fromPhone)
    )
      return;
    const created = Date.parse(a.createdAt);
    const end = Math.min(
      Date.parse(a.expiresAt),
      Date.parse(run.startedAt) + 25 * minute,
    );
    if (
      !(created <= now) ||
      !db.messages.some(
        (m) =>
          outbound(m) &&
          m.notification?.runId === run.id &&
          m.notification.purpose === "approval" &&
          Date.parse(m.at) >= created &&
          Date.parse(m.at) <= now,
      )
    )
      return;
    add(
      key("approval", a.id),
      created + Math.min(3 * minute, Math.floor((end - created) * 0.6)),
      end - 15_000,
      "I’m still waiting for your decision. Please review the original request and reply there.",
    );
  });

  // Only a paired message or a task signed in through the web reminder flow
  // qualifies. The nudge never includes the task contents. Explicit timed
  // reminders have their own scheduler and are never replayed here.
  optional(() => {
    const task = db.personal?.tasks.find(
      (t) =>
        !t.done &&
        t.owner === owner &&
        t.source &&
        t.createdAt <= now &&
        now < t.createdAt + 3 * day &&
        db.messages.some((m) =>
          (digest(m.id) === t.source && inbound(m)) ||
          (m.channel === "console" && m.direction === "in" &&
            !m.privateKind && !m.failed && /^web_[a-f0-9]{12}$/.test(m.id) &&
            digest("console:" + m.id) === t.source && canScheduleFromWeb(db))),
    );
    if (task)
      add(
        key("task", task.source),
        task.createdAt + day,
        task.createdAt + 3 * day,
        "You still have an open task from earlier. You can ask to see your list whenever you’re ready.",
      );
  });
  return [...result.values()];
}
