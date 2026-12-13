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

export function unsupportedReceipt(reply: string, request: string) {
  const prose = reply
    .replace(/[*_`]/g, "")
    .replace(/[’‘]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
  return (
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

const nextStep =
  "Check the user's goal against ALL constraints before answering. If a candidate fails one (including total cost), or a required fact is missing, use a remaining lookup to verify the strongest new lead by its exact public name. If none, try a different source or approach. Don't ask permission to finish an already requested lookup. Stop when solved, the user limited the search, or you need new information.";

// One turn can afford three read-only observations and a final decision. A
// repeated call is skipped unless the first attempt failed temporarily.
// Control instructions are local constants, never derived from page content.
export class ReadAttempts {
  private seen = new Set<string>();
  private previous = new Set<string>();
  private retry?: string;
  private failures = 0;
  private remaining: number;
  hint = "";
  best = "";

  constructor(request: string) {
    this.remaining =
      /\b(?:do(?:n['’]t| not) (?:retry|try again)|no retr(?:y|ies)|(?:just|only) once|(?:just|only|at most) (?:one|1) (?:search|lookup|attempt|try))\b/i.test(
        request,
      )
        ? 1
        : 3;
  }

  get done() {
    return this.remaining === 0;
  }

  async run(
    tool: ReadTool,
    argument: string,
    read: () => Promise<Result>,
  ): Promise<string> {
    const key =
      tool +
      ":" +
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
      this.hint = this.previous.has(text)
        ? "The last lookup added nothing. Switch to a different specific lead or source. " +
          nextStep
        : nextStep;
      this.previous.add(text);
      this.best = text;
    }
    if (this.done)
      this.hint =
        "No more lookups are available. Report only supported findings. Clearly say which requirements could not be verified.";
    return text;
  }
}
