import { isLocationText } from "../personal/location";
import { publicPlace } from "../personal/public-place";
import { researchForAgent } from "../personal/research";
import { capability, type Turn } from "./model";
import { ReadAttempts, unsupportedReceipt } from "./recovery";
import { safeWebUrl } from "./urls";
import {
  compareForecasts,
  comparisonRequested,
  expandForecastDates,
  needsAnother,
  observation,
  oneForecast,
  otherService,
  reportedWindow,
  singleSource,
} from "./weather-evidence";

export const weatherTool = capability(
  "weather",
  "Check a local forecast or current conditions, including a decision that depends on rain. An activity or packing note on its own does not need a forecast.",
  {
    place:
      "Only a public city or district verbatim from the current message. When answering a day clarification, keep the city just supplied for this forecast. Empty if unknown. No addresses, people, coordinates, or inferred location.",
  },
);

export const askCity = "Which city should I check the forecast for?";
export const askDay = "Which day should I check the forecast for?";
export const noForecast =
  "I couldn’t verify the forecast for that place and time.";

const conditions =
  /\b(?:rain(?:s|y|ing|fall)?|drizzl(?:e|ing)|showers?|precipitation|thunderstorms?|storms?|stormy|snow(?:y|ing|fall)?|hail|windy|sunny|cloudy|overcast|foggy|humid|freezing|dry skies|clear skies)\b/i;
const weather =
  /\b(?:weather|forecasts?|umbrella|raincoat|rain jacket|temperature|how (?:hot|cold|warm|windy)|stay dry)\b/i;
const noSearch =
  /\b(?:(?:do not|don['’]t|never|without) (?:\w+ )?(?:look(?:ing)?|check(?:ing)?|search(?:ing)?|brows(?:e|ing)|research(?:ing)?|us(?:e|ing))|no (?:web|search|lookup|browsing))\b/i;
const outing =
  /\b(?:recommend\w*|suggest\w*|ideas?|activities|things to do|outings?|indoor\w*|what (?:else )?(?:can|could|should|would) (?:i|we|you) (?:do|try)|where (?:can|could|should) (?:i|we) go)\b/i;
const explicitForecast = [
  /\b(?:will|is) it (?:going to |supposed to |likely to )?(?:rain\w*|snow\w*|be (?:hot|cold|sunny|wet|windy))\b/i,
  /\b(?:check|verify|confirm) (?:whether|if) (?:it |there )[^?.!]{0,30}\b(?:rain\w*|snow\w*)\b/i,
  /\b(?:check|compare|look up|what(?:['’]s| is)|how(?:['’]s| is)) [^?.!]{0,35}\b(?:weather|forecasts?|temperature|chance of rain)\b/i,
  /\bhow (?:hot|cold|warm|windy)\b/i,
];
const packingQuestion =
  /\b(?:should|do|will) (?:i|we) (?:need|bring|take|pack|carry|wear) [^?.!]{0,15}\b(?:umbrella|raincoat|rain jacket)\b/i;
const rainyDayActivity =
  /\brainy[ -]day (?=ideas?|activities|options?|picks?|outings?|plans?|trips?|dates?|alternatives?|places?|things to do)\b/gi;

function forecastQuestion(text: string) {
  if (noSearch.test(text) || (!weather.test(text) && !conditions.test(text)))
    return false;
  // A question mark can belong to the outing. Keep the user's premise
  // local unless they actually ask to check the conditions.
  const explicit = explicitForecast.some((pattern) => pattern.test(text));
  if (
    !explicit &&
    (/\b(?:rainy[ -]day|if it rains|in case of rain)\b/i.test(text) ||
      (outing.test(text) && !packingQuestion.test(text)))
  )
    return false;
  if (
    /\b(?:remind|reminder|task|draft|write|translate|explain|define|lyrics|story|poem|convert|usually|typically|average|climate|stock|sales|revenue|profit|market|earnings|economic|financial|oven|bake)\b/i.test(
      text,
    ) ||
    /^(?:why|how (?:does|do)|what causes|what is (?:an? )?(?:rain|umbrella|snow))\b/i.test(
      text,
    )
  )
    return false;
  if (
    /\b(?:umbrella|raincoat|rain jacket)\b/i.test(text) &&
    !/\b(?:rain|weather|forecast|do (?:we|i) need|will (?:we|i) need|should (?:i|we) (?:take|bring|pack|carry|wear)|can (?:i|we) leave)\b/i.test(
      text,
    )
  )
    return /^(?:umbrella|raincoat|rain jacket)(?: today| tomorrow| tonight)?\?$/i.test(
      text,
    );
  return (
    explicit ||
    comparisonRequested(text) ||
    /^(?:the )?(?:weather|forecast|temperature)\b/i.test(text) ||
    /\b(?:will it|is it|is there|any chance|chance of|how (?:cold|hot|warm|windy)|what['’]s|what is|check|look up|should (?:we|i)|do (?:we|i) need|will (?:we|i) need|can (?:i|we) leave)\b/i.test(
      text,
    ) ||
    /\?$/.test(text)
  );
}

function message(history: Turn[], index: number, role: "user" | "assistant") {
  const turn = history.at(index);
  return turn && "role" in turn && turn.role === role ? turn.content : "";
}

// Only resume our own unanswered forecast prompt. A date must be the whole
// answer. Never mine an earlier weather report or unrelated chat for a city.
function dayReply(text: string, history: Turn[]) {
  if (message(history, -1, "assistant") !== askDay) return;
  const window = windowFor(text);
  if (
    !window ||
    words(expandForecastDates(text)) !==
      words([window.when, window.part].filter(Boolean).join(" "))
  )
    return;
  const prior = message(history, -2, "user");
  if (forecastQuestion(prior)) return { request: prior, location: prior, window };
  const request = message(history, -4, "user");
  if (message(history, -3, "assistant") !== askCity || !forecastQuestion(request)) return;
  const city = prior.trim().replace(/(?:,? (?:thanks|please))?[.!?]*$/i, "");
  if (publicPlace(city)) return { request, location: city, city, window };
}

export function weatherRequest(text: string, history: Turn[]) {
  if (forecastQuestion(text)) return text;
  const prior = message(history, -2, "user");
  if (
    message(history, -1, "assistant") === askCity &&
    forecastQuestion(prior) &&
    /^[\p{L} ,.'’-]{2,60}$/u.test(text) &&
    !/\b(?:no|yes|stop|cancel|never mind|instead|forget|help|don't|don’t|tell|write|send|remind|call|show|add|search|book|forecast)\b/i.test(
      text,
    )
  )
    return prior;
  return dayReply(text, history)?.request;
}

export function unsolicitedForecast(question: string, request: string) {
  const topic = question.replace(rainyDayActivity, "");
  const lookup =
    /\b(?:weather|precipitation|chance of rain|rain chance|raining|snowing|current conditions)\b/i.test(
      topic,
    ) ||
    (conditions.test(question) && /\bforecasts?\b/i.test(question)) ||
    (conditions.test(topic) && /\b(?:today|tonight|tomorrow|now|currently)\b/i.test(topic));
  return lookup && (noSearch.test(request) || !forecastQuestion(request));
}

// Catch a forecast volunteered in ordinary conversation, even if hedged.
// A conditional suggestion or a user's own observation is not a forecast.
export function weatherClaim(text: string, request: string) {
  if (
    /\b(?:write|translate|poem|lyrics|story|joke|explain|definition|convert)\b/i.test(
      request,
    )
  )
    return false;
  return text.split(/(?<=[.!?])\s+|\n/).some((line) => {
    const s = line.replace(/[*_]/g, "").replaceAll("’", "'").replace(rainyDayActivity, "").trim();
    if (
      /^(?:if |in case |whether |you (?:said|mentioned)|(?:do you want|want me|would you like) (?:me )?to (?:check|look)|i (?:can|could|can't|couldn't) (?:check|verify|look up))\b/i.test(
        s,
      )
    )
      return false;
    return (
      /\b(?:(?:you(?:'ll| will| won't| might| may| don't| do not)? need|no need for) (?:an? |your |the )?(?:umbrella|raincoat)|leave (?:your |the )?(?:umbrella|raincoat) (?:at home|behind))\b/i.test(
        s,
      ) ||
      (conditions.test(s) &&
        /\b(?:looks?|sounds?|seems?|likely|unlikely|possible|chance|risk|expect(?:ed)?|forecast|predict(?:ed)?|coming|ahead|today|tonight|tomorrow|later|outside|currently|here|now|is|are|may|might|could|will|won't|should|going to|no|it's|it'll)\b/i.test(
          s,
        )) ||
      /\b(?:it(?:'s| is|'ll| will| should| might| may| could)|expect|forecast|weather|skies)\b[^.!?]{0,42}\b(?:dry|wet|\d{1,3}\s*(?:°|degrees))|\b(?:rain|snow|showers?)['’]s (?:possible|likely|coming)\b/i.test(
        s,
      ) ||
      (/\b(?:cold|warm|hot|cool)\b/i.test(s) &&
        /\b(?:outside|tomorrow|tonight|forecast|weather|this afternoon)\b/i.test(
          s,
        ))
    );
  });
}

function words(text: string) {
  return (
    " " +
    text
      .toLowerCase()
      .replace(/[^\p{L}\d]+/gu, " ")
      .trim() +
    " "
  );
}

function windowFor(request: string) {
  request = expandForecastDates(request);
  const dates = request.match(
    /\b(?:tomorrow|tonight|today|(?:this |next )?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday|weekend)|(?:january|february|march|april|may|june|july|august|september|october|november|december) (?:0?[1-9]|[12]\d|3[01])(?:,? 20\d\d)?)\b/gi,
  );
  const times = request.match(
    /\b(?:morning|afternoon|evening|night|noon|midnight|(?:1[0-2]|[1-9]) ?[ap]m)\b/gi,
  );
  const day = dates?.[0],
    part = times?.[0];
  const current =
    /\b(now|currently|current|right now|is it raining|is it snowing)\b/i.test(
      request,
    );
  // A quoted probability or a requested source count is not a clock time.
  // Only the matched date and time can become part of the public question.
  const rest = request
    .replace(day ?? "", "")
    .replace(part ?? "", "")
    .replace(/\b(?:100|[1-9]?\d)\s*(?:%|percent\b)/gi, "")
    .replace(
      /\b[12] (?:(?:independent|weather) )?(?:sources?|forecasts?|search(?:es)?|lookups?)\b/gi,
      "",
    );
  if (
    (dates?.length ?? 0) > 1 ||
    (times?.length ?? 0) > 1 ||
    /\b(?:yesterday|last|next|week|month|year|day after|hours?)\b|\d/i.test(
      rest,
    )
  )
    return;
  const when = day ?? (current && !part ? "now" : "today");
  return { when, part };
}

// This is a filtered public read. Neither a generated search string nor a
// user message is forwarded. The app supplies the topic and time constraints.
export async function checkWeather(
  request: string,
  text: string,
  place: string,
  attempts: ReadAttempts,
  history: Turn[] = [],
) {
  const reply = dayReply(text, history);
  if (reply?.city && !place) place = reply.city;
  if (
    !place ||
    !/^[\p{L}][\p{L} ’',.-]{0,43}\p{L}$/u.test(place) ||
    !words(reply?.location ?? text).includes(words(place)) ||
    /^(?:city|area|town)$|\b(?:my|home|here|me|nearby|location|school|office|house|address|street|road|avenue|drive|lane|apartment|weather|today|tomorrow|now|where|unknown)\b/i.test(
      place,
    )
  )
    return askCity;
  const window = reply?.window ?? windowFor(request);
  if (!window) return askDay;
  const { when, part } = window;
  const period = [when, part].filter(Boolean).join(" ");
  const rain = /\b(?:umbrella|rain\w*|showers?|precipitation)\b/i.test(request);
  const topic = rain ? "rain chance" : "conditions and temperature";
  const intent = request === text ? request : request + " " + text;
  const compare = comparisonRequested(intent);
  let first: ReturnType<typeof observation> | undefined;
  // Recovery and corroboration share the same two reads. Keep the first
  // useful observation even when the next read fails or exhausts the quota.
  for (let n = 0; n < 2 && !attempts.done; n++) {
    const source = first
      ? otherService(first)
      : n
        ? "official weather service"
        : "local weather";
    const query = [
      place,
      first && !part
        ? (period + " " + reportedWindow(first.fact)).trim()
        : period,
      source,
      topic,
      "include city and day",
      compare || first
        ? "one original forecast with exact date and local period" +
          (rain ? " and percent" : "")
        : "",
    ]
      .join(" ")
      .trim();
    let accepted: ReturnType<typeof observation> | undefined;
    let blocked = false;
    const result = await attempts.run("research", query, async () => {
      const found = await researchForAgent(query, "verify");
      if (found.status !== "verified") {
        blocked = found.status === "blocked";
        return found;
      }
      const [line, ...links] = found.text.split("\n");
      const fact = line.replace(/^Web research · /, "");
      const match = words(fact);
      if (
        line !== fact &&
        links.length &&
        links.every((url) => safeWebUrl(url) && !isLocationText(url)) &&
        !isLocationText(fact) &&
        !unsupportedReceipt(fact, request) &&
        match.includes(words(place)) &&
        (when === "now"
          ? /\b(?:now|currently|current)\b/i.test(fact)
          : words(expandForecastDates(fact)).includes(words(when))) &&
        (!part || match.includes(words(part))) &&
        !/\b(?:unknown|unavailable|unverified|typically|usually|average|yesterday|historical|climate|no (?:data|forecast|information)|could not|couldn['’]t|not (?:found|available|verified))\b/i.test(
          fact,
        ) &&
        (rain
          ? /\b(?:rain(?:s|ing|y|fall)?|showers?|precipitation|dry|drizzle)\b/i.test(
              fact,
            )
          : conditions.test(fact) || /\d\s*(?:°|degrees)/i.test(fact))
      ) {
        accepted = observation(fact, links);
        return found;
      }
      return { status: "unverified", text: noForecast };
    });
    if (accepted) {
      if (first) return compareForecasts(first, accepted, intent);
      if (!needsAnother(intent, accepted))
        return compare ? oneForecast(accepted) : result;
      first = accepted;
    }
    if (blocked) return first ? oneForecast(first) : result;
    if (singleSource(intent)) break;
  }
  return first ? oneForecast(first) : noForecast;
}
