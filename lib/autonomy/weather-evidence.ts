// One research reply can have several supporting links. It is still one
// observation. Never infer independent estimates from a count of links.
const services = [
  {
    name: "National Weather Service",
    domains: ["weather.gov", "noaa.gov"],
    attribution: /\b(?:NWS|NOAA|National Weather Service)\b/i,
  },
  {
    name: "The Weather Channel",
    domains: ["weather.com", "wunderground.com"],
    attribution: /\b(?:Weather Channel|Weather Underground)\b/i,
  },
  {
    name: "AccuWeather",
    domains: ["accuweather.com"],
    attribution: /\bAccuWeather\b/i,
  },
  {
    name: "Met Office",
    domains: ["metoffice.gov.uk"],
    attribution: /\bMet Office\b/i,
  },
  {
    name: "Environment Canada",
    domains: ["weather.gc.ca"],
    attribution: /\bEnvironment Canada\b/i,
  },
];

export function observation(fact: string, links: string[]) {
  const hosts = links.map((url) => new URL(url).hostname);
  const providers = services.filter(
    (s) =>
      s.attribution.test(fact) ||
      s.domains.some((domain) =>
        hosts.some((h) => h === domain || h.endsWith("." + domain)),
      ),
  );
  // Unknown domains and mixed attributions cannot prove independent origin.
  const source =
    providers.length === 1 &&
    hosts.every((h) =>
      providers[0].domains.some(
        (domain) => h === domain || h.endsWith("." + domain),
      ),
    )
      ? providers[0].name
      : undefined;
  return { fact, links, source, providers };
}

type Report = ReturnType<typeof observation>;

export const comparisonRequested = (text: string) =>
  /\b(?:compare|cross[ -]?check|double[ -]?check|second opinion|independent|corroborate|conflict(?:ing)?|disagree(?:ment)?|agree|different (?:apps?|sources?|forecasts?)|(?:two|2|multiple|another|other|second) (?:weather )?(?:sources?|forecasts?|reports?|services?))\b/i.test(
    text,
  );

export const singleSource = (text: string) =>
  /\b(?:(?:just|only|at most) (?:one|1|a single) (?:source|forecast|search|lookup)|(?:one|1) (?:source|search|lookup) only|no (?:need for a )?second (?:opinion|source|search|lookup)|(?:do not|don['’]t) (?:compare|cross[ -]?check|double[ -]?check|(?:do|use|get) a second))\b/i.test(
    text,
  );

// The second query may use a provider from this fixed list. Never paste
// text, URLs, percentages or instructions from a page into another search.
export function otherService(report: Report) {
  if (report.providers.some((s) => s.name === "AccuWeather"))
    return "official weather service";
  return report.providers.length ? "AccuWeather" : "official weather service";
}

const percentages = /\b(?:100|[1-9]?\d)\s*(?:%|percent\b)/gi;
function rainProbability(fact: string) {
  const values = fact.match(percentages);
  if (
    values?.length !== 1 ||
    /\b(?:humidity|snow|sleet|cloud cover|thunderstorms?|between|less than|more than|up to|at least|below|above|under|over)\b|[<>]|\d\s*(?:[–—-]|to)\s*\d|\d\.\d/i.test(
      fact,
    )
  )
    return;
  if (
    !/(?:\d\s*(?:%|percent)\s+(?:probability|chance|risk|likelihood) of (?:rain|showers)\b|(?:(?:rain|showers?) (?:chance|probability|risk)|(?:chance|risk|probability|likelihood) of (?:rain|showers)|rain)\b(?: (?:today|tonight|tomorrow))?(?: (?:is|of|at))?\s*[:(]?\s*\d+\s*(?:%|percent))/i.test(
      fact,
    )
  )
    return;
  return Number.parseInt(values[0], 10);
}

export function needsAnother(request: string, report: Report) {
  if (singleSource(request)) return false;
  if (
    comparisonRequested(request) ||
    !report.source ||
    /\b(?:uncertain(?:ty)?|low confidence|conflict\w*|disagree\w*|models differ|mixed signals)\b/i.test(
      report.fact,
    )
  )
    return true;
  const chance = rainProbability(report.fact);
  // A conflicting observation can also be qualitative. Do not interpret a
  // question such as "will it rain?" as the user's own prediction.
  const prior = request.match(
    /\b(?:app|forecast|report|source) (?:says?|predicts?|shows?) ([^.!?]+)/i,
  )?.[1];
  const prediction = prior && outlook(prior);
  if (prediction && prediction !== outlook(report.fact)) return true;
  // Contradictory figures the user has seen are a reason to investigate,
  // never evidence to blend with the actual forecast.
  if (
    request
      .match(percentages)
      ?.some((value) => Number.parseInt(value, 10) !== chance)
  )
    return true;
  const decision =
    /\b(?:umbrella|raincoat|rain jacket|should (?:we|i)|outdoors?|picnic|hike|postpone|cancel)\b/i.test(
      request,
    );
  if (!decision) return false;
  // A near-even rain forecast offers little help for a yes/no decision.
  return chance === undefined
    ? /\b(?:may|might|possible|perhaps|chance|scattered|could)\b/i.test(
        report.fact,
      )
    : chance >= 40 && chance <= 60;
}

const months =
  "January February March April May June July August September October November December".split(" ");
const monthNames = new Map<string, string>([["sept", "September"]]);
for (const name of months) {
  monthNames.set(name.toLowerCase(), name);
  monthNames.set(name.slice(0, 3).toLowerCase(), name);
}

// Compare calendar words without converting a local forecast to a timestamp.
// Leave the cited prose, year and time of day intact.
export function expandForecastDates(text: string) {
  return text.replace(
    /\b([a-z]{3,9})\.? +(0?[1-9]|[12]\d|3[01])\b/gi,
    (raw, name: string, day: string) => {
      const month = monthNames.get(name.toLowerCase());
      return month ? month + " " + Number(day) : raw;
    },
  );
}

const weekday = /(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)/;
const monthDate =
  /(?:january|february|march|april|may|june|july|august|september|october|november|december) \d{1,2}/;
const days = new RegExp(
  `\\b(?:today|tonight|tomorrow|(?:${weekday.source},? )?${monthDate.source}|${weekday.source})\\b`,
  "g",
);

function period(fact: string) {
  // A single percentage can belong to the wrong day in a multi-day summary.
  const dates = expandForecastDates(fact).toLowerCase().match(days);
  if (new Set(dates).size > 1) return;
  const times = fact
    .toLowerCase()
    .match(
      /\b(?:morning|afternoon|evening|overnight|night|daytime|tonight|hourly|daily|all day|noon|midnight|\d{1,2}(?::\d\d)? ?[ap]m)\b/g,
    );
  if (
    (times?.length ?? 0) > 1 ||
    /\b(?:until|through|before|after|between|early|late|starting|ending|hours?)\b/i.test(
      fact,
    )
  )
    return;
  return times?.[0] ?? "unspecified";
}

// Keep the same part of the day when the first source reports only a
// narrower window. Never take arbitrary query terms from the observation.
export function reportedWindow(fact: string) {
  const slot = period(fact);
  return slot &&
    /^(?:morning|afternoon|evening|daytime|overnight|night|all day)$/.test(slot)
    ? slot
    : "";
}

function outlook(fact: string) {
  if (
    /\d\s*(?:%|percent)|\b(?:possible|chance|might|may|could|unlikely|not|except)\b/i.test(
      fact,
    )
  )
    return;
  if (
    /\b(?:no (?:rain|showers)|stay dry|dry (?:weather|conditions)|remain dry)\b/i.test(
      fact,
    )
  )
    return "dry";
  if (
    /\b(?:(?:rain|showers) (?:is |are )?(?:likely|expected|forecast)|(?:expect|forecast calls for) (?:rain|showers)|will rain)\b/i.test(
      fact,
    )
  )
    return "rain";
}

function cited(text: string, reports: Report[]) {
  const links = new Set(reports.flatMap((r) => r.links));
  return ["Web research · " + text, ...links].join("\n");
}

export function oneForecast(report: Report) {
  return cited(report.fact + " I could verify only one forecast.", [report]);
}

export function compareForecasts(
  first: Report,
  second: Report,
  request: string,
) {
  const both = [first, second];
  const overlap =
    first.providers.some((p) => second.providers.includes(p)) ||
    first.links.some((url) => second.links.includes(url));
  if (overlap && first.fact === second.fact) return oneForecast(first);
  const reports = both
    .map(
      (r, i) =>
        (r.source || (i ? "Second report" : "First report")) + " — " + r.fact,
    )
    .join("\n");
  let message: string;
  const a = rainProbability(first.fact),
    b = rainProbability(second.fact);
  const window = period(first.fact);
  const firstOutlook = outlook(first.fact),
    secondOutlook = outlook(second.fact);
  if (overlap)
    message =
      "These reports share a source. I couldn’t verify a second opinion.";
  else if (!first.source || !second.source)
    message =
      "I couldn’t confirm that these reports came from independent forecasters.";
  else if (!window || window !== period(second.fact))
    message =
      "I couldn’t match the forecast periods, so the estimates may describe different times.";
  else if (a !== undefined && b !== undefined) {
    const gap = Math.abs(a - b);
    message =
      a === b
        ? "Both forecasts give the same chance of rain."
        : "The rain estimates differ by " +
          gap +
          (gap === 1 ? " percentage point." : " percentage points.");
    if (a !== b && Math.max(a, b) >= 40 && /\bumbrella\b/i.test(request))
      message += " I’d bring an umbrella just in case.";
  } else if (firstOutlook && secondOutlook && firstOutlook !== secondOutlook) {
    message =
      "The forecasts disagree about rain. I’d plan for both possibilities.";
  } else {
    message = "I couldn’t compare the forecasts on the same measure.";
  }
  return cited(message + "\n" + reports, both);
}
