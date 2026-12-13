import type { ResearchMode } from "../personal/research";

// Pure checks apply to planner replies only. Actual action receipts go directly
// from the owning tool to the user, without going through the planner.
export function missingProvider(text: string) {
  const request = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[?.!]+$/, "");
  const booking =
    /^(?:(?:please|(?:can|could|would) you|help me|i (?:need|want|would like)(?: to)?) )*(?:(?:book|schedule|make|set up|arrange)(?: me)? )?(?:an? |my )?(?:appointment|visit)\b/.exec(
      request,
    );
  if (!booking) return false;
  const tail = request.slice(booking[0].length).trim();
  return (
    !tail ||
    /^(?:(?:please|for me|today|tomorrow|on|at|this|next|week|morning|afternoon|evening|monday|tuesday|wednesday|thursday|friday|saturday|sunday|\d{1,2}(?::\d{2})? ?[ap]m)\b *)+$/.test(
      tail,
    )
  );
}

function plainReceipt(reply: string) {
  return reply
    .normalize("NFKC")
    .replace(/\p{Cf}/gu, "")
    .replace(/[*_`]/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

// Chat history is never evidence of the current list. Distinguish changes,
// list membership and inventory claims from an offer to help.
function listClaim(reply: string, request: string) {
  const prose = reply
    .replace(/\bto[-‐‑ ]do(?=s?\b)/gi, "todo")
    .replace(/\b(?:i (?:can't|couldn't|cannot) (?:tell|verify|confirm|check)|i'm not sure) (?:if|whether) [^.!?,;—]{1,80}(?=[.!?,;—]|$)/gi, "")
    .replace(/\b(?:just|already|now|still|successfully|safely|currently) /gi, "")
    .replace(/\b(it|that|reminder|task)'s /gi, "$1 is ")
    .replace(/\bthey're /gi, "they are ")
    .replace(/\b(?:i've|i have|we've|we have) /gi, "I ");
  const change =
    /\b(?:i|we) (?:added|checked|took|crossed) .{1,510} (?:to|off) (?:your|the) (?:task |todo )?list\b/i.test(prose) ||
    /\b(?:i|we) (?:saved(?! \$)|recorded|logged|checked off|marked (?:it|that|task)|cancell?ed|deleted|removed|rescheduled|cleared|set (?:up )?(?:your|the|a) reminder)\b/i.test(prose) ||
    /^(?:saved(?! \$)|added|recorded|logged|checked off|(?:cancell?ed|removed|deleted|scheduled|completed|set) (?:your |the |a )?(?:task|reminder))\b/i.test(prose) ||
    /\b(?:tasks?|reminders?) (?:#?\d+ )?(?:marked (?:as )?(?:done|complete)|completed?|done|saved|added|cancell?ed|deleted|rescheduled|removed)\b/i.test(prose) ||
    /\b(?:tasks?|reminders?|that|it|they) (?:#?\d+ )?(?:is|are|was|were|has|have) (?:been )?(?:marked (?:as )?(?:done|complete)|completed?|done|saved|added|cancell?ed|deleted|rescheduled|removed)\b/i.test(prose) ||
    /\b(?:reminder|task) [^.!?]{1,100} (?:is|was|has been) (?:cancell?ed|deleted|rescheduled|removed|saved)\b/i.test(prose) ||
    /\breminders? (?:#?\d+ )?(?:(?:is|was|has been) )?(?:scheduled|set)\b/i.test(prose);
  const membership =
    /\b(?:is|are|was|were|both|back|added|saved|kept) (?:both |all |back )?(?:on|in|to) (?:your|the) (?:(?:task|todo|reminder) )?list\b/i.test(prose) ||
    /\b(?:i|we) (?:put|wrote|placed|have|got) [^.!?]{1,100} (?:on|in) your (?:(?:task|todo) )?list\b/i.test(prose) ||
    /\byour (?:tasks?|reminders?|(?:(?:task|todo|reminder) )?list) (?:includes?|contains?|has|shows?|is empty|is clear|are clear)\b/i.test(prose);
  const inventory =
    /\b(?:no|zero|you have|you've got|you got|you (?:don't|do not) have|i (?:don't|do not) see) (?:(?:any|no|\d+|one|two|three|open|pending|scheduled|active|upcoming|saved|other|more|remaining|recurring) )*(?:tasks?|reminders?|todos?)\b/i.test(prose) ||
    /^(?:open |pending |upcoming |your )?(?:tasks|reminders)(?: ?[:—-]| 1[.)])/i.test(prose);
  const shortReceipt =
    /\b(?:tasks?|reminders?|to-?dos?|my list)\b/i.test(request) &&
    /^(?:done|all set|you(?:'re| are) (?:all set|caught up)|cancell?ed|completed|removed|deleted|marked|cleared|set|nothing (?:pending|scheduled|left)|\d+[.)] )\b/i.test(prose);
  return change || membership || inventory || shortReceipt;
}

export function unsupportedReceipt(reply: string, request: string) {
  const prose = plainReceipt(reply);
  return (
    listClaim(prose, request) ||
    /\b(?:i(?:'ve| have)?|we(?:'ve| have)?) (?:just |successfully )?(?:booked|sent|scheduled|submitted|paid|emailed|purchased|reserved|ordered|added|set a reminder)\b/i.test(
      prose,
    ) ||
    /\b(?:appointment|visit|reservation|booking|request|form|application|message|email|reminder|payment)(?:'s| (?:is|was|has been))? (?:now |successfully )?(?:confirmed|sent|submitted|scheduled|booked|reserved|delivered|received|accepted|processed)\b/i.test(
      prose,
    ) ||
    /\b(?:has |have )?(?:received|accepted|confirmed) (?:your|the) (?:appointment|reservation|booking|request|form|application|message|email|payment)\b/i.test(
      prose.replace(
        /\b(?:hasn't|haven't|not|never) (?:received|accepted|confirmed)\b/gi,
        "",
      ),
    ) ||
    /\b(?:your (?:card|account) (?:was|has been) charged|(?:it|that|the form|the request) went through|(?:I|we)(?:'ll| will) (?:retry|resubmit|re-send)|(?:retry and )?pay the fee for you)\b/i.test(prose) ||
    /\bsuccessfully submitted\b/i.test(prose) ||
    (/^(?:done|all set|you(?:'re| are) all set|sent|submitted|booked)(?:[!. ,—]|$)/i.test(
      prose,
    ) &&
      /\b(?:book|schedule|submit|send|email|reserve|order|pay|remind|apply|appointment|reservation|request)\b/i.test(
        request,
      ))
  );
}

type ReadTool = "research" | "availability" | "machine";
type Outcome = "verified" | "blocked" | "transient" | "unverified";
type Result = { status: Outcome; text: string };

// Compare the fields in one claim with one calendar row. The calendar uses
// Pacific time and omits the year. Never infer a year or a relative date.
const slotText = (text: string) =>
  text.normalize("NFKC").toLowerCase().replace(/’/g, "'")
    .replace(/([ap])\.m\.?/g, "$1m").replace(/[ \t]+/g, " ");
const monthDay = /\b(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? (\d{1,2})(?:st|nd|rd|th)?\b/g;
const weekday = /\b(?:mon(?:day)?|tue(?:s|sday)?|wed(?:nesday)?|thu(?:rs?|rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)\b/g;
const clock = /\b(\d{1,2})(?::(\d{2}))? ?([ap])m\b|\b(\d{1,2}):(\d{2})\b/g;

function slotFields(text: string) {
  const fields = new Set<string>();
  for (const [, month, day] of text.matchAll(monthDay))
    fields.add(month.slice(0, 3) + Number(day));
  for (const [day] of text.matchAll(weekday)) fields.add(day.slice(0, 3));
  for (const [, hour, minute, period, h24, m24] of text.matchAll(clock)) {
    if (period && (+hour < 1 || +hour > 12)) fields.add("invalid");
    const h = h24 ? +h24 : +hour % 12 + (period === "p" ? 12 : 0);
    fields.add(h + ":" + (minute ?? m24 ?? "00"));
  }
  if (/\bnoon\b/.test(text)) fields.add("12:00");
  if (/\bmidnight\b/.test(text)) fields.add("0:00");
  for (const [zone] of text.matchAll(/\b(?:[pmce][sd]t|[mce]t|utc|gmt|eastern|mountain|central)\b/g))
    fields.add(zone);
  return fields;
}

export function mismatchedSlot(reply: string, schedules: string[]) {
  if (!schedules.length) return false;
  const calendars = new Map<string, Set<string>[]>();
  for (const schedule of schedules) {
    const [header, ...lines] = slotText(schedule).split(/\r?\n/);
    const openings = /^next openings for (.+?)(?: \(america\/los_angeles\))?$/.exec(header);
    const name = openings?.[1] ??
      /^cal\.com shows no openings for (.+) in the next \d+ days/.exec(header)?.[1] ??
      /^i couldn't check availability for (.+) right now\./.exec(header)?.[1];
    if (!name) continue;
    // Exclude the handoff and booking URL. Neither can substantiate a slot.
    const rows = openings ? lines.slice(0, 3)
      .filter((line) => !/^(?:nothing has been booked|https?:)/.test(line))
      .map(slotFields) : [];
    calendars.set(name, rows);
  }
  // Match the longest alias first (e.g. Cedar Studio before Cedar), using
  // literal names even for providers containing punctuation or Unicode.
  const names = [...calendars.keys()].sort((a, b) => b.length - a.length)
    .map((name) => name.replace(/[.*+?^$()|[\]{}\\]/g, "\\$&"));
  const provider = new RegExp(
    "(?<![\\p{L}\\p{N}])(?:" + (names.join("|") || "(?!)") + ")(?![\\p{L}\\p{N}])", "gu",
  );
  // A conjunction alone doesn't start a new claim. “Monday at 9 am and
  // 2 pm” still asserts both times for Monday.
  const boundary = new RegExp(
    "[\\n;!?]+|(?<!\\bdr)\\. +| +(?:while|whereas|but) +" +
    "|(?<=am|pm|pst|pdt|pacific|noon|midnight)(?:, |,? and )(?=" + provider.source + ")", "u",
  );
  for (const clause of slotText(reply).split(boundary)) {
    const owners = new Set(clause.match(provider));
    const claim = clause.replace(provider, "");
    const fields = slotFields(claim);
    if (/\b(?:today|tomorrow|yesterday|20\d{2}|\d{1,2}\/\d{1,2})\b/.test(claim)) return true;
    if (!fields.size) continue;
    if (owners.size > 1) return true;
    if (!owners.size) {
      // A bare time is useful with one schedule. An unrecognized provider
      // must never inherit the only known provider's availability.
      const rest = claim.replace(monthDay, "").replace(weekday, "").replace(clock, "")
        .replace(/\b(?:noon|midnight|pst|pdt|pt|pacific|time|at|on|is|the|next|opening|slot|available|earliest)\b/g, "");
      if (schedules.length !== 1 || /[\p{L}\p{N}]/u.test(rest)) return true;
    }
    const [owner] = owners.size ? owners : calendars.keys();
    const rows = calendars.get(owner);
    if (!rows?.some((row) => [...fields].every((field) => row.has(field)))) return true;
  }
  return false;
}

const nextStep =
  "Compare the evidence to each hard requirement. If a preference fails, immediately verify a promising named lead or use find_matches with the failed condition as a filter. Keep the original limit and quantity. Do not offer or ask to keep looking when the user already asked you to find a solution. If evidence is incomplete, target the missing fact on a primary source. Stop when solved or limited by the user.";
const checkMatch =
  "This is candidate discovery. Check which requirements the cited pages actually establish for the SAME candidate. For missing or secondary evidence, verify the strongest candidate by name on its official page. Never infer a price from hours or a ticket policy from a shop. Answer when direct evidence settles the requirements and no material dispute remains.";

// One turn can afford three read-only observations and a final decision. A
// repeated call is skipped unless the first attempt failed temporarily.
// Control instructions are local constants, never derived from page content.
export class ReadAttempts {
  private seen = new Set<string>();
  private previous = new Set<string>();
  private retry?: string;
  private failures = 0;
  private review: "unused" | "pending" | "finished" = "unused";
  private remaining: number;
  hint = "";
  best = "";
  foundCandidates = false;

  constructor(request: string) {
    const once =
      /\b(?:do(?:n['’]t| not) (?:retry|(?:search|check|try) again|cross[ -]?check|double[ -]?check)|no (?:more searches|retr(?:y|ies)|second (?:opinion|source|search|lookup))|(?:just|only|search|check) once|ask (?:me )?before (?:trying|retrying|searching))\b/i;
    const cap = /\b(?:(?:just|only|at most|up to|no more than|limit (?:it )?to|use) (?:a )?(one|1|single|two|2) (?:web )?(?:search(?:es)?|lookups?|sources?|attempts?|try|tries)|(one|1|two|2) (?:web )?(?:search(?:es)?|lookups?|sources?|attempts?|try|tries) (?:only|max(?:imum)?|at most))\b/gi;
    this.remaining = once.test(request) ? 1 : 3;
    for (const m of request.matchAll(cap))
      this.remaining = Math.min(this.remaining, /^(?:two|2)$/i.test(m[1] || m[2]) ? 2 : 1);
  }

  get done() {
    return this.remaining === 0;
  }

  get retrySearch() {
    return !this.done && (this.retry !== undefined || this.review === "pending");
  }

  // Spend the spare planning step on a self-reported gap only. The planner
  // picks the next query from the original history and observations. A draft
  // never becomes a user message, a new source of facts or permission to act.
  reconsider(draft: string) {
    if (
      this.done ||
      this.review !== "unused" ||
      !/\b(?:i (?:don['’]t|do not) (?:yet )?have|i (?:can['’]t|cannot|couldn['’]t) (?:yet )?(?:verify|give|recommend|find|confirm)|no verified (?:option|plan|alternative)|i can (?:keep|continue) (?:looking|checking|searching)|i can (?:look for|find|check) (?:one|another|a different))\b/i.test(
        draft,
      )
    )
      return false;
    this.review = "pending";
    this.hint =
      "Your tentative answer leaves the request unresolved. Use the next lookup to close the gap. " + nextStep;
    return true;
  }

  async run(
    tool: ReadTool,
    argument: string,
    read: () => Promise<Result>,
    mode: ResearchMode = "verify",
  ): Promise<string> {
    if (this.review === "pending") this.review = "finished";
    const key =
      tool + ":" + mode + ":" +
      argument
        .toLowerCase()
        .trim()
        .replace(/\s+/g, " ")
        .replace(/[?.!]+$/, "");
    if (this.seen.has(key) && key !== this.retry) {
      this.hint =
        "This lookup was already attempted. Choose a materially different approach or explain the gap. " +
        nextStep;
      return "Skipped a duplicate lookup. No new evidence.";
    }
    this.retry = undefined;
    this.seen.add(key);
    this.remaining--;
    const { status, text } = await read().catch(() => ({
      status: "unverified" as const,
      text: "This lookup failed. No result was verified.",
    }));
    if (status === "blocked") {
      this.remaining = 0;
    } else if (status === "transient") {
      // A single retry may recover a timeout. A second service failure ends
      // attempts even if the model paraphrases the query.
      if (++this.failures === 2) this.remaining = 0;
      else this.retry = key;
      this.hint =
        "The lookup failed temporarily. Retry it once now or use a better public query, unless the user limited attempts.";
    } else if (status === "unverified") {
      this.hint =
        "The lookup produced no verified evidence. Try a different, narrower query for the missing fact. " +
        nextStep;
    } else {
      const repeated = this.previous.has(text);
      this.hint = repeated
        ? "This added no evidence. Change the search method or target a different primary source. " + nextStep
        : mode === "find_matches" ? checkMatch : nextStep;
      this.previous.add(text);
      // A candidate list must not replace a directly checked result if the
      // planner fails before it can evaluate the proposed matches.
      if (mode === "find_matches") this.foundCandidates = true;
      else if (!repeated) this.best = text;
    }
    if (this.done)
      this.hint =
        "No more lookups are available. Only recommend an option when every hard requirement is directly supported for that same option. Say which facts remain unknown.";
    else if (tool === "availability")
      this.hint =
        "A directory is not a schedule. Use availability for named providers until the user's request is answered. Check all requested calendars for a comparison, or follow the user's order and stop at the first match for a preference. Unknown availability differs from no openings. Never use public search for private calendars.";
    else if (tool === "research")
      this.hint += " You have " + this.remaining + (this.remaining === 1 ? " lookup" : " lookups") + " left.";
    return text;
  }
}
