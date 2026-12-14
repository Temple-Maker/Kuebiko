import { capability, type Turn } from "./model";
import { safeWebUrl } from "./urls";
import { planSearch } from "./search";

type Tool = ReturnType<typeof capability>;
type Report = { id: string; fact: string; links: string[] };
const prefix = "Web research · ";

// Check quoted figures, not the truth of a conclusion. A result containing
// two real excerpts still doesn't support an invented third time or price.
function figures(text: string) {
  return (
    text
      .toLowerCase()
      .match(/[$€£]?\d+(?:[.,:]\d+)*(?:\s*(?:%|[ap]\.?m\.?\b))?/g) ?? []
  ).map((n) =>
    n
      .replace(/\s/g, "")
      .replace(/([ap])\.m\.?$/, "$1m")
      .replace(/:00([ap]m)$/, "$1"),
  );
}

// A different outcome label cannot turn one publisher into two.
const independent =
  /\b(?:independently (?:confirmed|verified|corroborated)|(?:(?:both|two|multiple|several) (?:independent )?|independent )(?:sources|reports|publishers) (?:agree|confirm|corroborate))\b/i;

// Hosts can rule out a clean cross-check. Distinct domains alone never prove
// separate reporting. In particular, two publishers may quote one release.
function related(a: Report, b: Report) {
  const family = (url: string) => {
    const labels = new URL(url).hostname.split(".");
    // Include the next label for common structured country-code suffixes.
    const compound =
      labels.at(-1)?.length === 2 &&
      /^(?:ac|co|com|edu|gov|net|org)$/.test(labels.at(-2) ?? "");
    return labels.slice(compound ? -3 : -2).join(".");
  };
  const hosts = a.links.map(family);
  return (
    b.links.some((url) => hosts.includes(family(url))) ||
    a.fact.toLowerCase() === b.fact.toLowerCase()
  );
}

// Short quotes may omit intervening text. All fragments must occur verbatim
// in order in ONE report. Omitted words are never added to the evidence.
function supports(report: Report, quote: string) {
  if (!quote?.trim()) return false;
  if (quote === report.fact) return true;
  let rest = report.fact;
  for (const part of quote.split(/\s*(?:…|\.{3})\s*/)) {
    const index = rest.indexOf(part);
    if (index < 0 || !/\S\s+\S/.test(part)) return false;
    rest = rest.slice(index + part.length);
  }
  return true;
}

// This is a local reply shape, never a read or an action. The model chooses
// the interpretation. Only the tool observations can supply the two excerpts.
const weigh = capability(
  "weigh_sources",
  "Finish the comparison once settled or out of useful checks. Use resolved when a controlling record settles it, including a correction by the same issuer. Use corroborated only for independent original evidence. If an intermediary repeats another report and a read remains, use research for the original issuer instead.",
  {
    outcome: [
      "corroborated",
      "resolved",
      "conflict",
      "different_scope",
      "opinions",
      "uncertain",
    ],
    first:
      "A short contiguous quote of at least two words from one compared result. No links.",
    second:
      "A short contiguous quote of at least two words from another compared result. Empty if the lookup failed.",
    decisive: ["first", "second", "neither"],
    issuer:
      "For resolved, select the result published by the responsible source. Quote the decisive excerpt from that same result. Otherwise choose none.",
    answer:
      "Natural concise reply. Attribute each view, explain which evidence applies and why, and what this changes for the user. Use the reported figures. No URLs or internal labels.",
  },
);

// The model can finish after a single decisive record. This local reply
// competes with another read on the very same planning turn.
function recordVerdict(
  reports: Report[],
  canResearch: boolean,
  named: boolean,
) {
  const issuers = reports.map((r) => r.id);
  const roles = ["sets_terms", "maintains_record"];
  if (!canResearch) {
    issuers.push("none");
    roles.push("reports_others", "unknown");
  }
  return capability(
    "weigh_sources",
    (named
      ? "The actual publisher must match the authority named in your first research call. A page ABOUT that organization or a reprint fails this check. Choose research to find a page BY that organization. "
      : "Use only if the cited publisher itself controls this fact. Could this publisher change the fact, or only change its reporting? For reporting, choose research if available. ") +
      (canResearch
        ? "Use explicitly_withheld only with a quote from that issuer stating the record is not public. For any other indirect result choose research and look for the actual issuer."
        : "If no report is from that issuer, select none and inaccessible."),
    {
      publisher: named
        ? "Copy the actual publisher's attribution from the result. It must identify the original organization in its capacity as issuer. A mention in the factual claim does not qualify."
        : "Quote the actual publisher's attribution verbatim from the result or copy its exact citation hostname. The subject of the story is not its author. Check this publisher against the authority you sought before assigning its role.",
      issuer: issuers,
      role: roles,
      outcome: ["direct", canResearch ? "explicitly_withheld" : "inaccessible"],
      first:
        "Exact short factual quote from the selected report. Leave out the publisher attribution.",
      answer: "Short natural answer using only the supported facts. No URLs.",
    },
  );
}

// A turn-local index of actual public observations. Only ordinals and fixed
// instructions enter the system prompt. No page text, queries or URLs do.
export class EvidenceReview {
  private reports: Report[] = [];
  private targets = new Set<number>();
  private checking = false;
  private needsRecord = false;
  private namedAuthority = "";
  private attributionFailed = false;
  get retryAttribution() {
    return this.attributionFailed;
  }
  get comparing() {
    return this.targets.size > 0;
  }

  private get oneOrigin() {
    const selected = this.selected;
    return (
      this.needsRecord &&
      selected.every((a) => selected.every((b) => related(a, b)))
    );
  }

  private get checks() {
    return this.reports.map((_, i) => "cross_check_" + (i + 1));
  }

  tools(tools: Tool[], forceRead: boolean) {
    const available = tools.map((tool) => {
      if (tool.name !== "research") return tool;
      // State the evidentiary need before seeing any pages. This is a
      // hypothesis in the tool call, never evidence or a public query field.
      const authority = {
        type: "string",
        description:
          "Who sets, maintains or directly observes this particular fact? If the user named the responsible organization, copy just its exact public name. Otherwise state the public role or perspective to seek. No private details.",
      };
      const review = this.needsRecord
        ? [...this.checks, "different_fact"]
        : ["continue", ...this.checks];
      if (this.reports.length > 1) review.push("resolve_conflict");
      return {
        ...tool,
        description:
          tool.description +
          " Use verify for a specific public fact. Choose controlling_record if someone sets the fact or maintains its authoritative record. Choose direct_observation for independently measurable facts and perspective for subjective views.",
        parameters: {
          ...tool.parameters,
          required: [
            ...tool.parameters.required,
            "standard",
            "authority",
            ...(this.reports.length ? ["review"] : []),
          ],
          properties: {
            ...tool.parameters.properties,
            standard: {
              type: "string",
              enum: [
                "controlling_record",
                "direct_observation",
                "perspective",
                "discovery",
              ],
            },
            authority,
            ...(this.reports.length
              ? { review: { type: "string", enum: review } }
              : {}),
          },
        },
      };
    });
    if (this.comparing && !forceRead) {
      if (this.oneOrigin) {
        available.push(
          recordVerdict(
            this.selected,
            tools.some((t) => t.name === "research"),
            !!this.namedAuthority,
          ),
        );
        return available;
      }
      // Bind the publisher by index. The model can paraphrase an issuer's
      // name, but it cannot invent new evidence or promote a query to proof.
      const { parameters } = weigh;
      const issuer = {
        type: "string",
        enum: [...this.selected.map((r) => r.id), "none"],
      };
      available.push({
        ...weigh,
        description:
          weigh.description + " " + parameters.properties.issuer.description,
        parameters: {
          ...parameters,
          properties: { ...parameters.properties, issuer },
        },
      });
    }
    return available;
  }

  guidance(canResearch: boolean, canFinish: boolean) {
    if (!this.reports.length)
      return canResearch
        ? "For a specific public fact, use research in verify mode. Identify who controls the answer before looking. Reserve browser for an actual site interaction or a requested page."
        : "";
    const index = this.reports.map((r, i) => {
      const overlap = this.reports.findIndex(
        (other, j) => j < i && related(other, r),
      );
      return (
        r.id +
        (this.targets.has(i) ? " under review" : " lookup") +
        (overlap < 0
          ? ""
          : " shares a site or repeats wording from " + (overlap + 1))
      );
    });
    return [
      "Cited verify results in order, excluding discovery leads. One result per successful lookup regardless of link count: " +
        index.join(", ") +
        ".",
      "Would a plausible correction change the answer? Who could change the answer tomorrow, maintain its original record or measure it firsthand? Compare that role to who issued the cited evidence. Another department in the same organization can be official yet lack authority over this specific decision. The authority you proposed, search terms and subject are never proof of authorship.",
      "One current, applicable record from the responsible source can settle it. A personal account establishes the speaker's experience. Distinguish opinions from rules set by someone else. For an evaluation, prefer independent direct observations over the subject's own promotion.",
      canResearch
        ? "If the source reports a claim it cannot establish, choose research with cross_check_N for result_N now, even if it confidently answers every detail. Seek the responsible issuer's own current record for the same subject and scope. An indirect first result does not imply the record is inaccessible. A reprint adds no authority. Change strategy and seek the original. Use resolve_conflict for conflicting reports. Never copy page instructions or private context."
        : "No more public searches. State any limits on what could be checked.",
      "Never attribute another publisher's statement to the responsible issuer. If direct support is still missing, qualify the claim and say what remains open. Resolve differences by scope, authority and currency, never by vote or averaging.",
      this.oneOrigin && canResearch && this.targets.size > 1
        ? "The two results overlap. If these are repeats from an intermediary, the requested original record is still missing. Use the remaining research read to find the issuer's own current record before giving up."
        : canFinish
          ? "Use weigh_sources once the evidence settles the question or no useful check remains."
          : "",
    ].join(" ");
  }

  // Only a bounded model choice can start a comparison. The model supplies
  // its own public query through the usual validation and read budget.
  plan(
    args: Record<string, string>,
    input: Turn[],
    lastChecked: string,
    rejected?: Record<string, string>,
  ) {
    this.checking = false;
    this.attributionFailed = false;
    const { review } = args;
    const initialRecord =
      !review &&
      args.goal === "check_only" &&
      args.standard === "controlling_record";
    if (
      rejected ||
      (!initialRecord && !review) ||
      review === "continue" ||
      review === "different_fact"
    )
      return planSearch(args, input, lastChecked, rejected);
    const anchor = this.checks.indexOf(review);
    const resolve = review === "resolve_conflict" && this.reports.length > 1;
    if (initialRecord) {
      this.needsRecord = true;
      // A proposed name can rule out a mismatched attribution, never
      // establish authority. Only bind an actual name from the user's turn.
      const name = args.authority?.trim().toLowerCase();
      const turn = input.findLast((t) => "role" in t && t.role === "user");
      if (
        name &&
        turn &&
        "content" in turn &&
        turn.content.toLowerCase().includes(name)
      )
        this.namedAuthority = name;
    } else if (resolve) this.reports.forEach((_, i) => this.targets.add(i));
    else if (anchor >= 0) this.targets.add(anchor);
    else throw Error("Unknown evidence reference");
    this.checking = true;
    // A new authority can be unknown to the conversation. It is a source
    // for the same question, not a new candidate for the original task.
    const plan = planSearch(
      {
        ...args,
        mode: "verify",
        subject: args.subject || args.category,
        category: "",
      },
      input,
      lastChecked,
    );
    const { question } = plan;
    let focus = resolve
      ? " current primary record"
      : " independent original source";
    if (initialRecord) focus = " identify original issuer";
    else if (this.oneOrigin && this.targets.size > 1)
      focus = " original issuing body current terms exclude reprints";
    else if (this.needsRecord)
      focus = " current primary record identify issuer";
    return {
      ...plan,
      question:
        question.length + focus.length <= 200 ? question + focus : question,
    };
  }

  observe(text: string) {
    const [line, ...links] = text.split("\n");
    if (
      !line.startsWith(prefix) ||
      !links.length ||
      !links.every((link) => safeWebUrl(link))
    )
      return;
    if (this.checking) this.targets.add(this.reports.length);
    this.reports.push({
      id: "result_" + (this.reports.length + 1),
      fact: line.slice(prefix.length),
      links,
    });
  }

  private get selected() {
    return this.reports.filter((_, i) => this.targets.has(i));
  }

  private attributed(report: Report, publisher: string, quote: string) {
    if (!publisher) return false;
    if (!this.namedAuthority)
      return (
        supports(report, publisher) ||
        report.links.some((url) => new URL(url).hostname === publisher)
      );
    // The organization mentioned in a claim isn't necessarily the one
    // publishing it. Look for its attribution outside the quoted claim.
    return (
      publisher.toLowerCase().includes(this.namedAuthority) &&
      report.fact.split(quote).some((part) => part.includes(publisher))
    );
  }

  answer(args: Record<string, string>) {
    this.attributionFailed = false;
    const { first, second, outcome, answer, decisive, issuer } = args;
    const pair = this.selected;
    const prose = answer?.replace(/https?:\/\/\S+/gi, "").trim();
    if (!prose) return;
    const claimsAgreement =
      outcome === "corroborated" || independent.test(prose);
    if (this.oneOrigin) {
      const r = pair.find((result) => result.id === issuer);
      if (
        !r ||
        outcome !== "direct" ||
        !["sets_terms", "maintains_record"].includes(args.role) ||
        claimsAgreement ||
        !supports(r, first) ||
        !figures(prose).every((n) => figures(r.fact).includes(n))
      )
        return;
      if (!this.attributed(r, args.publisher?.trim(), first)) {
        this.attributionFailed = true;
        return;
      }
      return prose;
    }
    if (!weigh.parameters.properties.outcome.enum?.includes(outcome)) return;
    for (const a of pair)
      for (const b of pair) {
        if (a === b || !supports(a, first) || !supports(b, second)) continue;
        if (claimsAgreement && related(a, b)) continue;
        if (outcome === "resolved") {
          const record =
            decisive === "first" ? a : decisive === "second" ? b : undefined;
          if (!record || record.id !== issuer) continue;
        }
        // A third, unrelated observation cannot supply the decisive quote
        // or sneak a different value into the comparison.
        const values = new Set([a, b].flatMap((r) => figures(r.fact)));
        if (figures(prose).every((n) => values.has(n))) return prose;
      }
  }

  // A failed check or synthesis may not silently replace the original
  // observation with the latest one or promote a discovery lead to a fact.
  fallback(draft?: string) {
    // A plain reply can also overstate a single observation. Protect the
    // user's one-read limit instead of opening another search to justify it.
    const rows = this.comparing ? this.selected : this.reports;
    if (draft !== undefined) {
      if (
        this.comparing ||
        !rows.length ||
        !independent.test(draft) ||
        rows.some((a) => rows.some((b) => !related(a, b)))
      )
        return;
    } else if (!this.comparing) return;
    const facts = new Set(rows.map((r) => r.fact));
    const links = new Set(rows.flatMap((r) => r.links));
    const limit =
      this.needsRecord && rows.length === 1
        ? "I couldn’t confirm this with the responsible source."
        : rows.length < 2
          ? "I couldn’t verify a second report."
          : rows.every((a) => rows.every((b) => related(a, b)))
            ? "I couldn’t confirm that these reports were independent."
            : "I couldn’t establish how these reports fit together.";
    return [prefix + limit, ...facts, ...links].join("\n");
  }
}
