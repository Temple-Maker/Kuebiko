import { verifiedMailRequest } from "../autonomy/mail";
import type { Context } from "../autonomy/state";
import { read, type Message } from "../store";
import { publicPlace } from "./public-place";
import { lookupProvider } from "./research";
import { isService, services } from "./provider-services";

// The model sees dialogue to understand the goal. Its authority to supply
// search terms is much smaller: fresh words from this user in one conversation.
function humanTurns(text: string, ctx: Context) {
  const phone = ctx.by === "photon";
  if (!phone && ctx.by !== "web") return [];
  const log = read().messages;
  const cutoff = log.findLastIndex(
    (m) =>
      m.direction === "in" &&
      /^(?:please +)?(?:forget\b|clear (?:my |the )?(?:history|chat|location)\b)/i.test(
        m.text.trim(),
      ),
  );
  const rows = log
    .slice(cutoff + 1)
    .filter((m) => m.channel === (phone ? "photon" : "console"));
  const now = Date.now();
  const valid = (row: Message) =>
    !row.failed &&
    !row.privateKind &&
    !row.notification &&
    !row.phoneOffer &&
    !row.callbackOffer &&
    !row.reactionTo &&
    !row.mocked &&
    now - Date.parse(row.at) < 300_000 &&
    Date.parse(row.at) <= now;
  const current = rows.at(-1);
  if (
    !current ||
    current.direction !== "in" ||
    current.text !== text ||
    !valid(current) ||
    (phone && (current.id !== ctx.photonId || !verifiedMailRequest(text, ctx)))
  )
    return [];
  const turns = [text];
  let target = !ctx.parentMessageId;
  for (let i = rows.length - 3; i >= 0 && turns.length < 6; i -= 2) {
    const q = rows[i],
      a = rows[i + 1],
      next = rows[i + 2];
    if (
      !valid(q) ||
      !valid(a) ||
      q.direction !== "in" ||
      a.direction !== "out" ||
      Date.parse(q.at) > Date.parse(a.at) ||
      Date.parse(a.at) > Date.parse(next.at) ||
      (phone &&
        (a.replyTo !== q.id ||
          a.mocked !== false ||
          !a.providerId ||
          log.filter((m) => m.providerId === a.providerId).length !== 1 ||
          !verifiedMailRequest(q.text, {
            by: "photon",
            photonId: q.id,
            sentAt: q.photonOrigin?.sentAt,
          }) ||
          !(Date.parse(a.at) <= Date.parse(next.photonOrigin?.sentAt ?? ""))))
    )
      break;
    // A fresh question, including the legacy provider question, can supply
    // context. An unsolicited result, notification or finished action cannot.
    if (!a.text.includes("?") && !a.text.startsWith("I didn’t search.")) break;
    if (ctx.parentMessageId === a.providerId || ctx.parentMessageId === q.id)
      target = true;
    turns.unshift(q.text);
  }
  return target ? turns : [];
}

// Match a whole public city, with a state when the name is ambiguous.
// Drop links and addresses before checking the user's own words.
function supplied(text: string, place: string) {
  const words = text
    .toLowerCase()
    .replace(/(?:https?:\/\/|www\.)\S+|\S+@\S+/gi, " ")
    .replace(/ +/g, " ");
  const city = place.split(", ")[0].toLowerCase();
  const names = place === "San Francisco, CA" ? [city, "sf"] : [city];
  return names.some((name) => {
    const literal = name.replaceAll(".", "\\.");
    const pattern = new RegExp(
      "(?:^|[^a-z0-9./-])(" + literal + ")(?=$|[^a-z0-9-])",
      "g",
    );
    for (const match of words.matchAll(pattern)) {
      const tail = words.slice(match.index! + match[0].length);
      const qualifiers =
        /^,? ([a-z]+(?: [a-z]+){0,2})/.exec(tail)?.[1].split(" ") ?? [];
      for (let n = qualifiers.length; n > 0; n--) {
        const exact = publicPlace(
          name + ", " + qualifiers.slice(0, n).join(" "),
        );
        if (exact) return exact === place;
      }
      if (/^, [a-z]{2}\b/i.test(tail)) return false;
      if (publicPlace(name) === place) return true;
    }
    return false;
  });
}

export async function directoryResult(
  text: string,
  ctx: Context,
  proposal: Record<string, string>,
) {
  const turns = humanTurns(text, ctx);
  const { service, city } = proposal;
  if (!turns.length)
    return "I couldn’t connect that reply to the request. What kind of care and which city should I look for?";
  const source = turns
    .join("\n")
    .replace(/(?:https?:\/\/|www\.)\S+|\S+@\S+/gi, " ");
  if (
    /\b(?:don['’]t|do not|never|stop|cancel|forget|no need to|never mind)\s+(?:\w+ ){0,2}(?:search|find|look|browse|check)\b/i.test(
      source,
    ) ||
    /^(?:no(?: thanks)?|stop|cancel|never ?mind|forget it)[.! ]*$/i.test(text)
  )
    return "I left it alone. Nothing was booked.";
  if (!isService(service) || !services[service].test(source))
    return /\btherap(?:y|ist)\b/i.test(source)
      ? "Do you mean physical therapy, counseling, or something else?"
      : "What kind of care should I look for?";
  const place = publicPlace(city);
  if (!place || !turns.some((t) => supplied(t, place)))
    return "Which city and state should I search in?";
  // Rebuild from the vocabulary and Gazetteer. No query, medical detail,
  // insurer, user ID, free text or generated URL can flow to the search.
  const option = await lookupProvider(service, place);
  if (!option)
    return (
      "I couldn’t verify an appointment page for " +
      service +
      " in " +
      place +
      ". I haven’t booked anything." +
      (service === "physical therapy"
        ? " You can also check the American Physical Therapy Association’s directory.\nhttps://www.choosept.com/find-a-pt"
        : "")
    );
  const coverage =
    proposal.coverage === "requested" ||
    /\b(?:insurance|insurer|in.network|covered|coverage|my plan)\b/i.test(
      source,
    );
  return (
    option.name +
    " in " +
    place +
    " has an appointment page. " +
    (coverage
      ? "I haven’t verified your coverage or checked openings. "
      : "I haven’t checked openings. ") +
    "Nothing’s booked yet.\n" +
    option.url
  );
}
