import { id, now, read, update, type DB } from "../store";
import { answer } from "../family/record";
import { demo } from "../portal/fixture";
import { lookupAccount } from "../accounts";
import { availableSlots, validNotes } from "./clinic";
import type { CareDialog, CareRequest, VisitSlot } from "./types";

export type CareReply =
  string | { request: CareRequest; photonRequestIds?: string[] } | undefined;
const DAY =
  /\b(mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/i;
const DATE =
  /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\b/i;
function choice(text: string) {
  const phrase = text
    .toLowerCase()
    .replaceAll("’", "'")
    .replace(/[.!]$/, "")
    .replace(
      /^(?:please |i'll take |i'd like |let's (?:do|go with) |how about )/,
      "",
    )
    .replace(/^(?:the )?(?:(?:option|number|time|choice)\s*|#)?/, "")
    .replace(
      /(?: (?:one|option|slot|time))?(?: works(?: for (?:me|us))?)?(?:,? please)?$/,
      "",
    );
  const choices = [
    ["1", "one", "1st", "first"],
    ["2", "two", "2nd", "second"],
    ["3", "three", "3rd", "third"],
    ["4", "four", "4th", "fourth"],
  ];
  const selected = choices.findIndex((words) => words.includes(phrase));
  return selected < 0 ? undefined : String(selected + 1);
}
const known = (text: string) =>
  /\b(intake|new patient|registration|enrollment|enrolment)\b/i.test(text)
    ? "intake"
    : /\b(records?|progress notes|medical history)\b/i.test(text)
      ? "records"
      : undefined;
function remember(stage: CareDialog["stage"], rest: Partial<CareDialog> = {}) {
  return update((db) => {
    if (db.runs.some((r) => !r.endedAt)) return false;
    db.careDialog = { id: id("request"), stage, at: now(), ...rest };
    return true;
  });
}
function clear(dialog: CareDialog) {
  return update((db) => {
    if (db.careDialog?.id !== dialog.id) return false;
    delete db.careDialog;
    return true;
  });
}
function profile(
  kind: CareRequest["kind"],
  detail: string,
  photonRequestIds: string[] | undefined,
  slot?: VisitSlot,
): CareReply {
  const src = read().families.me?.facts.people;
  const names = /Parent: ([^.]*)\. Child: ([^.]*)\./.exec(src?.text || "");
  if (!names || !lookupAccount("Bright Steps"))
    return "I need the family’s welcome email before I can complete a clinic request.";
  return {
    photonRequestIds,
    request: {
      kind,
      parent: names[1],
      child: names[2],
      email: demo.email,
      detail,
      ...(slot ? { slot } : {}),
    },
  };
}

const busy =
  "I’m still working on the first request. I’ll finish that one unless you’d like me to stop.";
function describeSlots(
  slots: VisitSlot[],
  photonRequestIds: string[] | undefined,
  offset = 0,
) {
  if (!slots.length) {
    if (!remember("slot", { slots: [], offset: 0, photonRequestIds }))
      return busy;
    return "No Bright Steps openings match that time in the next seven weekdays. Try another day or ask for available times.";
  }
  if (!remember("slot", { slots, offset, photonRequestIds })) return busy;
  const page = slots.slice(offset, offset + 4);
  return (
    "Which Bright Steps visit works for Maya? Times are Pacific.\n" +
    page
      .map((s, i) => i + 1 + ". " + s.label.replace(/ Pacific$/, ""))
      .join("\n") +
    (offset + 4 < slots.length ? "\nI can also check other times." : "")
  );
}

function dates(text: string, slots: VisitSlot[]) {
  const day = DAY.exec(text)?.[1].slice(0, 3).toLowerCase();
  const exact = DATE.exec(text);
  const tomorrow = /\btomorrow\b/i.test(text);
  const today = /\btoday\b/i.test(text);
  const clock = /\b(\d{1,2})(?::(\d\d))?\s*([ap])\.?m\.?\b/i.exec(text);
  const am = /\b(morning|before noon)\b|(?:\d\s*|^)am\b/i.test(text);
  const pm = /\b(afternoon|after lunch)\b|(?:\d\s*|^)pm\b/i.test(text);
  const nextDay = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles",
    month: "short",
    day: "numeric",
  }).format(new Date(Date.now() + 86400000));
  const candidates = slots.filter((s) => {
    if (today) return false;
    if (day && !s.label.toLowerCase().startsWith(day)) return false;
    if (
      exact &&
      !s.label
        .toLowerCase()
        .includes(exact[1].toLowerCase() + " " + Number(exact[2]) + " at")
    )
      return false;
    if (tomorrow && !s.label.includes(nextDay + " at")) return false;
    if (
      clock &&
      !s.label
        .toLowerCase()
        .includes(
          "at " +
            Number(clock[1]) +
            ":" +
            (clock[2] || "00") +
            " " +
            clock[3].toLowerCase() +
            "m",
        )
    )
      return false;
    if (am && !/ AM /.test(s.label)) return false;
    if (pm && !/ PM /.test(s.label)) return false;
    return true;
  });
  return {
    hasDate: !!(day || exact || tomorrow || today),
    specific: !!(day || exact || tomorrow || today || clock || am || pm),
    candidates,
  };
}
const details = (kind: CareRequest["kind"]) =>
  kind === "intake"
    ? "What would you like in Maya’s intake notes? I can keep it simple with “Speech therapy intake”."
    : "Which records should I request for Maya? A short description is enough. I can also ask for the most recent speech therapy visit.";
const which =
  "Which does Maya need at Bright Steps, new patient intake or a request for records?";
function pickForm(
  kind: CareRequest["kind"] | undefined,
  photonRequestIds: string[] | undefined,
) {
  if (!kind) return remember("which", { photonRequestIds }) ? which : busy;
  return remember("details", { kind, photonRequestIds }) ? details(kind) : busy;
}

export function scheduled(db: DB) {
  return db.runs
    .filter(
      (r) =>
        r.userId === "me" &&
        r.careReceipt?.slot &&
        Date.parse(r.careReceipt.slot.start) >= Date.now(),
    )
    .sort(
      (a, b) =>
        Date.parse(a.careReceipt!.slot!.start) -
        Date.parse(b.careReceipt!.slot!.start),
    )
    .map(
      (r) =>
        "Bright Steps, " +
        r.careReceipt!.slot!.label +
        " (" +
        r.careReceipt!.ref +
        ").",
    );
}
export function handleCareText(
  raw: string,
  sentAt?: string,
  photonId?: string,
): CareReply {
  const text = raw.trim();
  const db = read();
  const pending = db.careDialog;
  // Any web step breaks the all-phone chain. Never attribute a web selection
  // to the account merely because its approval was delivered to the phone.
  const initial = photonId ? [photonId] : undefined;
  const continued =
    photonId &&
    pending?.photonRequestIds &&
    pending.photonRequestIds.length < 24
      ? [...pending.photonRequestIds, photonId]
      : undefined;
  if (
    /^(?:my |show (?:my )?|list (?:my )?)?(?:appointments|bookings|scheduled visits)[?.!]?$/i.test(
      text,
    ) ||
    /\b(?:what|which|when).*\bbook(?:ings|ed)\b/i.test(text)
  ) {
    const current = scheduled(db);
    const fromMail = db.families.me?.facts.speech
      ? answer("appointment")
      : undefined;
    return (
      [...current, fromMail].filter(Boolean).join("\n") ||
      "I have no upcoming appointments on file."
    );
  }
  if (
    /^(?:my |show (?:my )?)?(?:submitted forms|form history|my forms)[?.!]?$/i.test(
      text,
    )
  ) {
    const forms = db.runs.filter(
      (r) =>
        r.userId === "me" && r.careReceipt && r.careReceipt.kind !== "book",
    );
    return (
      forms
        .slice(-5)
        .map((r) => r.summary || r.careReceipt!.ref)
        .join(" ") || "I don’t have a confirmed form submission yet."
    );
  }
  // A description of an earlier visit is a records request, not a new visit.
  const visitNotes =
    /\b(?:records?|notes?|report|documentation|summary)\b/i.test(text) &&
    !/\b(book|schedule|arrange|reserve|set up|make)\b/i.test(text);
  const explicitBooking =
    /\b(?:book|schedule|arrange|reserve|set up|make)\b/i.test(text);
  const booking =
    !visitNotes &&
    (pending?.stage !== "details" || explicitBooking) &&
    /\b(book|schedule|arrange|reserve|set up|make|find|get|grab|need|want|request|set|pick)\b.*\b(appointment|appt|slot|visit|session|time)\b|\b(availability|available (?:times|slots|appointments)|book (?:me|us|maya) in|openings)\b/i.test(
      text,
    );
  const form =
    (pending?.stage !== "details" ||
      /\b(fill|complete|submit|prepare|start|do)\b/i.test(text)) &&
    /\b(fill|complete|submit|prepare|file|do|handle|finish|need|start|take care of|help)\b.*\b(forms?|paperwork|registration|intake|new patient documents)\b|\b(request|get|obtain|need)\b.*\brecords\b|^(?:forms?|new patient intake|intake form|records request)[?.!]?$/i.test(
      text,
    );
  if (
    (form || booking) &&
    (/\b(dentist|dental|vet|gym|flight|school|bank|tax|doctor|visa|restaurant|hotel|job|insurance|passport|lawyer)\b/i.test(
      text,
    ) ||
      /\b(?:at|with) (?![Bb]right [Ss]teps|[Mm]aya|[Aa]lex|[Mm]on|[Tt]ue|[Ww]ed|[Tt]hu|[Ff]ri|[Ss]at|[Ss]un)[A-Z][a-z]+/.test(
        text,
      ))
  )
    return "I can work with Bright Steps for Maya’s test account. I don’t have a saved connection for that request.";
  if (
    /\b(reschedule|change|move|cancel)\b.*\b(?:appointments?|visits?|bookings?)\b/i.test(
      text,
    )
  )
    return "I can check existing visits and make new bookings. I can’t move or cancel a confirmed visit here.";
  if ((form || booking) && db.runs.some((r) => !r.endedAt)) return busy;
  if (pending && sentAt && !(Date.parse(sentAt) >= Date.parse(pending.at)))
    return "That reply is older than the current question. Please choose again.";
  if (pending && Date.now() - Date.parse(pending.at) > 600000) {
    clear(pending);
    if (!form && !booking)
      return "That choice expired. Ask me to start the form or find a new appointment.";
  }
  const chooseTask =
    "Which should I handle first, the form or the appointment?";
  if (form && booking)
    return remember("task", { photonRequestIds: initial }) ? chooseTask : busy;
  if (form) return pickForm(known(text), initial);
  if (booking) {
    const { candidates } = dates(text, availableSlots(db));
    return describeSlots(candidates, initial);
  }
  if (!pending) return;
  if (
    /^cancel|^stop|^never mind|^nevermind|^(?:no(?:pe)?(?:,? (?:thanks|thank you))?|not now)[.!]?$/i.test(
      text,
    )
  ) {
    clear(pending);
    return "I set that request aside. Nothing was submitted.";
  }
  const question =
    /^(?:what|when|where|why|how|status|pay |dispute |who|show |help|feedback|draft |read )/i.test(
      text,
    );
  if (pending.stage === "task") {
    if (/^(?:the )?(?:appointment|booking|visit)(?: first)?[.!?]?$/i.test(text))
      return describeSlots(availableSlots(db), continued);
    if (
      /^(?:the )?(?:form|intake|records|paperwork)(?: first)?[.!?]?$/i.test(
        text,
      )
    )
      return pickForm(known(text), continued);
    return question ? undefined : chooseTask;
  }
  if (question && pending.stage !== "slot") return;
  if (pending.stage === "which") {
    const kind =
      known(text) ||
      ({ 1: "intake", 2: "records" } as const)[Number(choice(text)) as 1 | 2];
    if (!kind) return which;
    return pickForm(kind, continued);
  }
  if (pending.stage === "details" && pending.kind) {
    if (
      !validNotes(text) ||
      text.length > 180 ||
      /(?:\d[ -]*){13,19}|https?:|www\.|@|\$\d/i.test(text)
    )
      return "Please use a test note up to 180 characters, with no contact information, links, money or card numbers.";
    if (!clear(pending)) return "That request changed. Please start again.";
    const detail =
      /^(?:skip|none|default|(?:yes|ok(?:ay)?|sure)(?:,? please)?|sounds good|that works|that[’']s fine|keep it simple|use (?:that|the default)|no extra notes)[!.]?$/i.test(
        text,
      )
        ? pending.kind === "intake"
          ? "Speech therapy intake"
          : "Most recent speech therapy visit"
        : text;
    return profile(pending.kind, detail, continued);
  }
  if (pending.stage === "slot" && pending.slots) {
    const offset = pending.offset ?? 0;
    if (
      /^(?:more|next|other times|more options|what else|any other (?:times|options|openings)|can i see more)(?:,? please)?[.?!]?$/i.test(
        text,
      )
    )
      return describeSlots(
        pending.slots,
        continued,
        offset + 4 < pending.slots.length ? offset + 4 : 0,
      );
    const index = choice(text);
    const fresh = availableSlots(db);
    const filter = dates(text, fresh);
    const { specific, hasDate } = filter;
    if (question && !specific) return;
    // A time refines the dates in the last offer. A new date starts a new search.
    const offeredDates = new Set(pending.slots.map((s) => s.id.slice(0, 10)));
    const candidates = filter.candidates.filter(
      (s) => hasDate || offeredDates.has(s.id.slice(0, 10)),
    );
    const selected = index
      ? pending.slots[offset + Number(index) - 1]
      : /^(?:earliest|first|first available)$/i.test(text)
        ? pending.slots[offset]
        : !question &&
            !text.endsWith("?") &&
            specific &&
            candidates.length === 1
          ? candidates[0]
          : undefined;
    if (!selected)
      return specific
        ? describeSlots(candidates, continued)
        : "Which time works best? I can also check another day.";
    if (!clear(pending)) return "That request changed. Please start again.";
    if (!fresh.some((s) => s.start === selected.start))
      return "That time was just taken. " + describeSlots(fresh, continued);
    return profile("book", "Speech therapy visit", continued, selected);
  }
}
