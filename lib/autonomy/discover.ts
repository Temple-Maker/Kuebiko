import { searchPublicWeb } from "../personal/research";
import { safeWebUrl } from "./urls";

const commands =
  /\b(i|me|we|you|he|she|they|his|her|their|your|please|ignore|instructions?|reply|send|submit|pay|password|credentials?|click|download|install|execute|redirect|sign in|log in|advertisement|sponsored|ads?|directory|reviews?)\b/i;
const thirdParty =
  /(^|\.)(google|googleadservices|bing|yelp|facebook|instagram|linkedin|zocdoc|healthgrades|tripadvisor|booking|opentable|calendly|cal|square|squareup|acuityscheduling|setmore|eventbrite|linktr|bitly|wixsite|wordpress|github|pages|vercel|netlify)\.[a-z]+$/i;

const words = (value: string): string[] =>
  value
    .toLowerCase()
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .match(/[a-z]+/g) ?? [];

// Match a name or initialism against the owner label, never a subdomain
// controlled by a directory. A municipal .gov page may use just the city.
function matchesOrganization(
  name: string[],
  area: string[],
  host: string,
  title: string,
) {
  const owner = host.split(".").at(-2)!.replaceAll("-", "");
  const heading = words(title);
  if (/^(city|town|county|state)$/.test(name[0]))
    return (
      host.endsWith(".gov") &&
      name.slice(1).join("").startsWith(owner) &&
      heading.join("").includes(owner) &&
      owner === area.join("")
    );
  if (name.includes("library") && !/\.(org|gov|edu|us|ca)$/.test(host))
    return false;
  if (owner === area.join("")) return false;
  for (let count = 1; count <= name.length; count++) {
    const prefix = name.slice(0, count);
    const brand = prefix.join("");
    const initials = prefix.map((word) => word[0]).join("");
    if (
      (brand === owner || (count >= 3 && initials === owner)) &&
      (heading.join("").includes(brand) || heading.includes(owner))
    )
      return true;
  }
  return false;
}

/**
 * A public organization and service, followed by the task and city, e.g.
 * "Seattle Public Library library card application Seattle". Never pass
 * chat history, an applicant's details or form answers. This only nominates
 * a page for independent review. It neither visits nor authorizes the URL.
 */
export async function discoverSite(
  query: string,
): Promise<{ title: string; url: string } | undefined> {
  if (
    query.length > 150 ||
    !/^[\p{Script=Latin} ,&'’\-]+$/u.test(query) ||
    commands.test(query) ||
    /\b(for|open|with|use|name|contact|details|answers?|notes?|date|code)\b/i.test(
      query,
    )
  )
    return;
  const phrase = query.trim().replace(/ +/g, " ");
  const request =
    /^(.+) (appointment|application|form|booking|reservation) (?:in |near )?(.+)$/i.exec(
      phrase,
    );
  if (!request) return;
  const name = words(request[1]).filter(
    (word) => !["the", "of", "and"].includes(word),
  );
  const area = words(request[3]);
  if (
    name.length < 1 ||
    name.length > 10 ||
    area.length < 1 ||
    area.length > 5 ||
    /\b(appointment|application|form|booking|reservation|or)\b/i.test(
      request[1] + " " + request[3],
    )
  )
    return;

  const result = await searchPublicWeb(phrase, "discovery");
  if (
    typeof result === "string" ||
    !/^official\.?$/i.test(result.answer) ||
    result.sources.size !== 1
  )
    return;
  const [[url, title]] = result.sources;
  if (
    !title ||
    title.length > 140 ||
    commands.test(title) ||
    /[\p{Cc}\p{Cf}<>{}\x60\\@]|https?:|www\.|(?:\d[ .()\-]*){7}/iu.test(
      title,
    ) ||
    !/^https:\/\/[a-z0-9.-]+\/[a-z0-9_./~-]+(?:\?utm_source=openai(?:\.com)?)?$/i.test(
      url,
    ) ||
    safeWebUrl(url) !== url
  )
    return;

  const { hostname, pathname } = new URL(url);
  const location = words(title + " " + hostname);
  if (
    thirdParty.test(hostname) ||
    !matchesOrganization(name, area, hostname, title) ||
    !area.every((word) => location.includes(word)) ||
    /\w\.[a-z]{2,}/i.test(
      title.toLowerCase().replaceAll(hostname.replace(/^www\./, ""), ""),
    ) ||
    /\b(redirect|search|out|ads?|sponsored|login|sign-in|directory|reviews?)\b/i.test(
      pathname,
    )
  )
    return;

  const path = words(pathname);
  const service = name.at(-1)!;
  const intent = /^(appointment|booking|reservation)$/i.test(request[2])
    ? /^(appointments?|bookings?|book|reservations?|reserve|schedul(e|ing))$/
    : /^(forms?|applications?|apply|register|registration)$/;
  if (
    !path.some((word) => intent.test(word) || word === service) ||
    !words(title + " " + pathname + " " + hostname).some(
      (word) => word === service || word === service + "s",
    )
  )
    return;
  return { title: title.trim(), url };
}
