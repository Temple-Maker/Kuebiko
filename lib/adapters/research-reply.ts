import { config } from "../config";
import { type Message } from "../store";
import { publicLink } from "../personal/research";
import { maxResearchSources, photonParts } from "./photon-links";

const prefix = "Web research · ";

// publicLink already checks the original URL for credentials and nested
// destinations. Also exclude app-specific parameters, even when encoded.
function publicQuery(search: string) {
  try {
    for (let n = 0; n < 3 && /%[\da-f]{2}/i.test(search); n++)
      search = decodeURIComponent(search);
    const fields = search.normalize("NFKC").split(/[?&;]/);
    return fields.every((field) => {
      const key = field.split("=", 1)[0].replace(/[^a-z0-9]/gi, "");
      return (
        !/^(?:watch|viewer|live|replay|activity|approvals?|approve|runs?|traces?|calendar|portal|redirect|return|next)(?:id|url|link|key)?$/i.test(
          key,
        ) && !/=[+ ]*\//.test(field)
      );
    });
  } catch {
    return false;
  }
}

export function citationFields(
  text: string,
  id: string,
): { researchLinks?: string[]; researchSources?: string[] } {
  const part = /^source-[a-f0-9]{64}-([1-9])$/.exec(id);
  const split = part !== null && Number(part[1]) <= maxResearchSources;
  if (split ? text.includes("\n") : !text.startsWith(prefix)) return {};
  const envelope = split ? prefix + "Reference\n" + text : text;
  const lines = envelope.split("\n");
  const links: string[] = [];
  while (lines.length > 1 && /^https:\/\//i.test(lines.at(-1)!)) {
    const original = lines.pop()!;
    if (
      links.length >= maxResearchSources ||
      original.length > 240 ||
      !publicLink(original) ||
      !publicQuery(new URL(original).search)
    )
      return {};
    links.unshift(original);
  }
  if (!links.length) return {};

  // Screen the complete list with the same host, route and prose rules as
  // Photon. Only the screening copy drops queries. Keep every href verbatim.
  const bases = links.map((link) => link.split("?", 1)[0]);
  const screened = photonParts(
    [...lines, ...bases].join("\n"),
    id,
    config.appUrl,
  );
  if (screened.length === 1) return {};
  const researchLinks = [...new Set(links)];
  return {
    researchLinks,
    researchSources: researchLinks.filter((link) => !link.includes("?")),
  };
}

// Remove only advertising attribution. Preserve the exact spelling, ordering,
// encoding and duplicates of meaningful query parameters.
function cleanSource(original: string) {
  const index = original.indexOf("?");
  if (index < 0) return original;
  const fields = original.slice(index + 1).split("&");
  const kept = fields.filter(
    (pair) =>
      !/^(?:utm_(?:source|medium|campaign|term|content|id)|gclid|fbclid)=/i.test(
        pair,
      ),
  );
  if (kept.length === fields.length) return original;
  return original.slice(0, index) + (kept.length ? "?" + kept.join("&") : "");
}

function asksForLinks(request: string) {
  return (
    !/\b(?:no|without|omit|skip|avoid|exclude|don['’]t|do not)\b/i.test(
      request,
    ) &&
    /\b(?:links?|urls?|citations?|with sources|include (?:your |the )?sources|cite (?:your |the )?sources|sources please)\b/i.test(
      request,
    )
  );
}

// Use prose written by the planner. Remove a generic closing offer only
// when it is a separate final paragraph, never a constraint or data point.
function readable(body: string) {
  return body
    .trim()
    .replace(
      /\n[ \t]*\n(?:if you(?: want|['’]d like),? i can |(?:do you )?want me to )(?:also )?(?:narrow|filter|refine|sort|rank|look for|find more)\b[^\n]{0,175}[?.!]?$/i,
      "",
    )
    .replace(
      /^(?:(?:here(?:['’]s| are) )?(?:a (?:couple|few)(?: of)?|two|three|some) (?:solid |good |great )?(?:options|picks|places)(?: (?:in|for|near) [^:\n]{1,65})?):\s*\n/i,
      "",
    )
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .trim();
}

export function phoneResearch(text: string, key: string, request: string) {
  if (!text.startsWith(prefix)) return;
  const { researchLinks } = citationFields(text, key);
  if (!researchLinks) {
    // Mixed tool results can include booking URLs or another independent
    // answer. Leave functional links and unrelated text in place.
    return { text: text.slice(prefix.length), researchLinks: undefined };
  }
  const lines = text.split("\n");
  while (lines.length && /^https:\/\//i.test(lines.at(-1)!)) lines.pop();
  const raw = lines.join("\n").slice(prefix.length);
  const answer = readable(raw) || raw.trim();
  const links = [...new Set(researchLinks.map(cleanSource))];
  if (asksForLinks(request))
    return {
      text: [answer, links.join("\n")].join("\n\n"),
      researchLinks: links,
    };
  return { text: answer, researchLinks: links };
}

// Keep the recorded bubble identical to what Photon received. Reconstruct
// the old envelope only for the authenticated console and source validation.
export function sourceEnvelope(m: Message) {
  const links = m.researchLinks;
  if (
    m.channel !== "photon" ||
    m.direction !== "out" ||
    m.privateKind ||
    !Array.isArray(links) ||
    links.length < 1 ||
    links.length > maxResearchSources ||
    !links.every((l) => typeof l === "string" && !/[\r\n]/.test(l))
  )
    return m.text;
  const suffix = links.join("\n");
  const body = m.text.endsWith("\n\n" + suffix)
    ? m.text.slice(0, -suffix.length - 2)
    : m.text;
  const envelope = prefix + body + "\n" + suffix;
  return citationFields(envelope, m.id).researchLinks ? envelope : m.text;
}

export function savedSources(m: Message) {
  return citationFields(sourceEnvelope(m), m.id).researchLinks?.map(
    cleanSource,
  );
}
