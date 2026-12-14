import type { Turn } from "../autonomy/model";
import { publicPlace } from "./public-place";

const days = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];
function outingDay(raw: string) {
  const date = new Date(
    new Date().toLocaleDateString("en-CA", {
      timeZone: "America/Los_Angeles",
    }) + "T12:00:00Z",
  );
  const name = raw.toLowerCase().replace(/^(?:this|on) /, "");
  const offset =
    name === "tomorrow"
      ? 1
      : name === "today"
        ? 0
        : (days.findIndex((day) => day.toLowerCase() === name) +
            7 -
            date.getUTCDay()) %
          7;
  date.setUTCDate(date.getUTCDate() + offset);
  return date
    .toLocaleDateString("en-US", {
      timeZone: "UTC",
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
    })
    .replaceAll(",", "");
}

// Convert a complete outing request to public eligibility criteria. A name,
// address, diagnosis, extra clause, or unrecognized place cannot become part
// of this query. The original chat never gets concatenated into the search.
export function publicOuting(text: string, revisedDay?: string) {
  if (text.length > 200 || /[\p{C}]/u.test(text)) return;
  const phrase = text
    .trim()
    .toLowerCase()
    .replace(/[‐‑–]/g, "-")
    .replace(/ +/g, " ")
    .replace(
      /^(?:(?:can|could|would) you )?(?:please )?(?:find|show|suggest|recommend|give)(?: me| us)? /,
      "",
    );
  const match =
    /^(?:(two|2|some|a few) )?((?:(?:fun|free|indoor|outdoor|family[- ]friendly|kid[- ]friendly|family|kids) )*)(things to do|activities|events|outings|workshops|museums|shows|attractions)(?: (?:with|for) (?:my |our |a |an )?([1-9]|1[0-7])[- ]years?[- ]olds?(?: child| kid| son| daughter)?)? (?:in|near) ([a-z .,'-]{2,65}?)(?: ((?:(?:this|on) )?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday)|today|tomorrow|this weekend))?[.!?]*$/i.exec(
      phrase,
    );
  if (!match) return;
  const [, count, filters, kind, age, city, when] = match;
  if (!age && !/family|kid/.test(filters)) return;
  const place = publicPlace(city);
  if (!place) return;
  const category = kind === "things to do" ? "activities" : kind;
  const modifiers = filters
    .split(" ")
    .filter((x) => ["indoor", "outdoor", "free"].includes(x));
  return [
    count === "two" || count === "2" ? "two" : "",
    ...modifiers,
    category,
    "for kids",
    age && "age " + age,
    "in",
    place,
    revisedDay
      ? outingDay(revisedDay)
      : when && (when === "this weekend" ? when : outingDay(when)),
  ]
    .filter(Boolean)
    .join(" ");
}

// A supplied rain constraint changes the kind of activity. A forecast
// request, topic change or unrelated previous turn stays with the planner.
export function outingGoal(text: string, history: Turn[]) {
  const direct = publicOuting(text);
  if (direct) return direct;
  return indoorRevision(text, history);
}

// A planner may ask for a venue's "address" or include incidental details
// from chat. For a public lead in THIS search, build the check from the
// matched name and the approved criteria. Keep the general privacy screen.
export function outingVerification(
  goal: string,
  subject: string,
  evidence: string[],
) {
  const name = subject.trim();
  if (!/^[\p{L}][\p{L} .’'&-]{2,64}$/u.test(name)) return;
  const key = (s: string) => " " + s.toLowerCase().replace(/[^\p{L}\d]+/gu, " ").trim() + " ";
  if (!evidence.some((answer) => key(answer).includes(key(name)))) return;
  const criteria = goal.replace(/^two /, "")
    .replace("for kids age", "age")
    .replace("dollars total for one adult and one child including fees", "dollars incl fees adult and child");
  const query = name + " hours fees registration " + criteria;
  return query.length <= 200 ? query : undefined;
}

function indoorRevision(
  text: string,
  history: Turn[],
  revision?: { city: string; day: string },
) {
  if (
    text.length > 250 ||
    !/\b(?:rain(?:y|ing)?|indoors?)\b/i.test(text) ||
    !/\b(?:recommend|suggest|instead|options?|alternatives?|what (?:can|should|could) we do)\b/i.test(
      text,
    ) ||
    /\b(?:forecasts?|weather|will it|is it|do not|don['’]t|no searches|forget|cancel|tomorrow|today|next|other city|instead of)\b/i.test(
      text,
    )
  )
    return;
  const prior = history.findLast((t) => "role" in t && t.role === "user");
  if (!prior || !("content" in prior)) return;
  const goal = publicOuting(prior.content, revision?.day);
  if (!goal || (revision && !goal.includes(" in " + revision.city + " ")))
    return;
  const amount =
    /\$(\d{1,4})(?:\.00)? (?:total|for (?:both|the two) of us|altogether)\b/i.exec(
      text,
    );
  if (
    !amount ||
    !/\b(?:both|the two) of us\b/i.test(text) ||
    !/age \d+\b/.test(goal)
  )
    return;
  return (
    goal
      .replace(/\b(?:indoor|outdoor) /g, "")
      .replace(/^(two )?/, "$1indoor ") +
    " up to " +
    amount[1] +
    " dollars total for one adult and one child including fees"
  );
}

// Recover an in-flight recommendation that an older release misrouted to
// weather. An isolated date or an unrelated city must not start a search.
export function clarifiedOuting(
  text: string,
  history: Turn[],
  askCity: string,
  askDay: string,
) {
  const day = text.trim().replace(/[.!?]+$/, "");
  if (
    !/^(?:tomorrow|today|(?:(?:this|on) )?(?:sunday|monday|tuesday|wednesday|thursday|friday|saturday))$/i.test(
      day,
    )
  )
    return;
  const message = (i: number, role: "assistant" | "user") => {
    const t = history.at(i);
    return t && "role" in t && t.role === role ? t.content : "";
  };
  if (
    message(-1, "assistant") !== askDay ||
    message(-3, "assistant") !== askCity
  )
    return;
  const city = publicPlace(message(-2, "user"));
  if (city)
    return indoorRevision(message(-4, "user"), history.slice(0, -4), {
      city,
      day,
    });
}

// Only expand the numeric date of this particular outing. Unrelated digit
// sequences still pass through the normal private-number check unchanged.
export function outingDates(query: string, goal: string) {
  return query.replace(/\b20\d\d-\d\d-\d\d\b/g, (iso) => {
    const date = new Date(iso + "T12:00:00Z");
    if (!Number.isFinite(date.getTime()) || !date.toISOString().startsWith(iso))
      return iso;
    const written = date
      .toLocaleDateString("en-US", {
        timeZone: "UTC",
        month: "long",
        day: "numeric",
        year: "numeric",
      })
      .replaceAll(",", "");
    return goal.includes(" " + written) ? written : iso;
  });
}
