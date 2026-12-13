// Read-only suggestions. The dispatcher owns quiet hours, dismissal, locking,
// rate limits and delivery. Nothing here authorizes a submission or a retry.
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { testInbox } from "../adapters/primitive";
import { current, get } from "../autonomy/state";
import { config } from "../config";
import { latestBooking } from "../mailbox/booking";
import { mailbox, sameInbox } from "../mailbox/state";
import { read, type DB, type Message } from "../store";
import { manualConfirmationStart, reservationSlot } from "./confirmed";
import { matchesInbound, pairing } from "./tasks";

type Candidate = { key: string; due: number; expires: number; body: string };
type Ledger = DB & {
  calReservations?: {
    claims: {
      slot: string;
      start?: number;
      uid?: string;
      approval: string;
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
      "A meeting you booked is coming up within the hour. Check your calendar for any changes and joining details.",
    );
  }

  // This operator-saved receipt and the live phone ledger can refer to the
  // same event. Never use a simulated clinic run as calendar evidence.
  const manual = optional(manualConfirmationStart);
  if (manual) meeting(manual);
  optional(() => {
    const item = get<{
      at: string;
      err: boolean;
      confirmed: boolean;
      canceled?: boolean;
    }>(config.dataDir, "clinic-callback.json");
    if (item?.err !== true || item.confirmed !== false || item.canceled) return;
    const at = Date.parse(item.at);
    if (at <= now)
      add(
        key("callback", at),
        at + 4 * hour,
        at + 2 * day,
        "I couldn’t verify the callback request. If you still need a call, please check with the office. I haven’t submitted it again.",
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
    for (const claim of db.calReservations?.claims ?? []) {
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
      const confirmed = db.messages.some(
        (m) =>
          /^confirm reservation [a-f0-9]{6}$/i.test(m.text) &&
          key(m.id) === claim.approval &&
          inbound(m),
      );
      if (confirmed) meeting(start);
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
        "Your test email draft expires soon. Text “email status” to review it or “cancel email” to discard it.",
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
          m.text === "send email" &&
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
        ? "That test email didn’t go through. Text “email status” to check it. I won’t resend it."
        : "Delivery is still unconfirmed. Please check the test inbox before sending again. I won’t retry.",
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
      "Your contact email draft expires soon. Review the earlier preview if you still want to send it, or text “cancel contact email”.",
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
      "Your web task is waiting for a reply. Text “web task status” to review the question or “stop web task” to stop.",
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
      "A request is still waiting for your decision. Please review the original approval message or text “stop” to cancel.",
    );
  });

  // A single gentle prompt for the oldest open phone task. Explicit timed
  // reminders have their own scheduler and are never replayed here.
  optional(() => {
    const task = db.personal?.tasks.find(
      (t) =>
        !t.done &&
        t.owner === owner &&
        t.source &&
        t.createdAt <= now &&
        now < t.createdAt + 3 * day &&
        db.messages.some((m) => digest(m.id) === t.source && inbound(m)),
    );
    if (task)
      add(
        key("task", task.source),
        task.createdAt + day,
        task.createdAt + 3 * day,
        "You have an open task from earlier. Text “my tasks” when you’re ready to review your list.",
      );
  });
  return [...result.values()];
}
