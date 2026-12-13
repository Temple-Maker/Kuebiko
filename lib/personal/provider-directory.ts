import { verifiedMailRequest } from "../autonomy/mail";
import type { Context } from "../autonomy/state";
import { read } from "../store";
import { physicalTherapyRequest } from "./pt-request";
import { publicPlace } from "./public-place";
import { lookupPhysicalTherapy } from "./research";
import { previousPhoneReply } from "./tasks";

const askCity =
  "Which city and state should I look in for a physical therapist?";
const choose =
  /^(?:please[ ,]+)?(?:just )?(?:find|pick|choose|recommend)(?: me)? one(?: for me)?(?:,? please)?[.!?]?$/i;

// A short answer may supply the *one* missing detail from the last exchange.
// Never infer the location from a profile, a pin or the assistant's question.
function followup(text: string, ctx: Context) {
  const db = read();
  const channel = ctx.by === "photon" ? "photon" : "console";
  const log = db.messages.filter((m) => m.channel === channel);
  const request = log.at(-3),
    reply = log.at(-2),
    current = log.at(-1);
  if (
    !request ||
    !reply ||
    !current ||
    current.text !== text ||
    current.direction !== "in" ||
    request.direction !== "in" ||
    reply.direction !== "out"
  )
    return;
  if (reply.text !== askCity && !choose.test(text)) return;
  const prior = physicalTherapyRequest(request.text);
  if (!prior) return;
  const legacy =
    prior.city &&
    reply.text.toLowerCase() ===
      (
        "Which physical therapist or clinic in " +
        prior.city +
        " do you want me to book with?"
      ).toLowerCase();
  if (!legacy && reply.text !== askCity) return;
  const city = legacy ? prior.city : text.replace(/^(?:in|near|around) +/i, "");
  if (!city || !publicPlace(city)) return choose.test(text) ? {} : undefined;
  const now = Date.now();
  if (channel === "photon") {
    // A native reply may identify the original request or its accepted answer.
    const target =
      ctx.parentMessageId === request.id || ctx.parentMessageId == null
        ? { ...ctx, parentMessageId: undefined }
        : ctx;
    if (!previousPhoneReply(db, target, Date.parse(ctx.sentAt ?? ""), now))
      return {};
  } else {
    const start = Date.parse(request.at),
      at = Date.parse(reply.at),
      end = Date.parse(current.at);
    if (
      ![request, reply, current].every((m) => !m.failed && !m.privateKind) ||
      !(now - start < 300_000 && start <= at && at <= end && end <= now)
    )
      return {};
  }
  return { city };
}

export async function handleProviderDirectory(text: string, ctx: Context) {
  if (
    process.env.KUEBIKO_AUTONOMY !== "1" ||
    !["web", "photon"].includes(ctx.by)
  )
    return;
  const request = physicalTherapyRequest(text) ?? followup(text, ctx);
  if (!request) return;
  if (ctx.by === "photon" && !verifiedMailRequest(text, ctx))
    return "I couldn’t verify that request. I didn’t search or book anything.";
  const place = request.city && publicPlace(request.city);
  if (!place) return askCity;
  // Pass only a normalized Gazetteer name, keeping the state where it
  // disambiguates e.g. Oakland, CA from Oakland, NJ.
  const city = place.split(", ")[0];
  const match = await lookupPhysicalTherapy(
    publicPlace(city) === place ? city : place,
  );
  if (!match)
    return (
      "I couldn’t verify an appointment page in " +
      place +
      ". I haven’t booked anything. You can also look in the American Physical Therapy Association’s directory.\nhttps://www.choosept.com/find-a-pt"
    );
  return (
    "I found " +
    match.name +
    " in " +
    place +
    ". Here’s their appointment page. I haven’t checked openings or booked anything.\n" +
    match.url
  );
}
