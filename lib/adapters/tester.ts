import { verifyStandardWebhook } from "./webhooks";
import { configuredTester, testerTarget } from "./tester-route";
import { config } from "../config";
import { read, update } from "../store";
import {
  recordPhotonInbound,
  sendPhoton,
  targetsPrivateMedia,
  type PhotonEvent,
} from "./photon";
import { receiveMedia, targetsIntake } from "./photon-media";
import { handleTaskText } from "../personal/tasks";
import { sourceReply } from "../personal/source-reply";
import { answer } from "../family/record";
import { converse } from "../autonomy/assistant";
import type { Context } from "../autonomy/state";

const intro =
  "Hi, I’m Florence. This is a separate demo with a fictional family. Try “What’s coming up for Maya?” or “What do I owe?” I can also help plan an outing or set a reminder. Please use made-up details.";
const unavailable =
  "This demo doesn’t connect to personal accounts or make payments, send email or book appointments. I can help with a draft or look up public information.";

async function testReply(text: string, ctx: Context) {
  if (
    /^(?:hello|hi|hey|help|start|demo|test|what can you do)(?: there| florence)?[?!. ]*$/i.test(
      text,
    )
  )
    return intro;
  if (
    /\b(?:gmail|google (?:calendar|drive)|inbox|pay my|pay (?:the|maya)|send (?:an? )?e?mail|book (?:an? |my )?appointment)\b/i.test(
      text,
    )
  )
    return unavailable;
  const simple = sourceReply(text, ctx) ?? (await handleTaskText(text, ctx));
  if (simple !== undefined) return simple;
  if (
    /\b(?:owe|bills?|copay|refill|iep|maya|bright steps|speech therapy|what.s coming up|duplicate charge)\b/i.test(
      text,
    )
  ) {
    const record = answer(text);
    if (record) return "Demo family · " + record;
  }
  return converse(text, ctx);
}

// Private worker, separate process and data directory. The owner handler and
// its account integrations are deliberately absent from this entrypoint.
export async function receiveTester(raw: string, headers: Headers) {
  const cfg = configuredTester();
  if (
    !cfg ||
    process.env.FLORENCE_TEST_WORKER !== "1" ||
    !verifyStandardWebhook(config.photon.webhookSecret, headers, raw)
  )
    return 401;
  const delivery = headers.get("webhook-id");
  if (!delivery || !/^[a-z0-9_-]{1,180}$/i.test(delivery)) return 400;
  let event: PhotonEvent;
  try {
    event = JSON.parse(raw);
  } catch {
    return 400;
  }
  const who = testerTarget(event, config.photon.projectId, cfg, Date.now());
  const m = event?.data?.object;
  if (!who || !m?.id || config.photon.spaceId || process.env.PHOTON_SENDER_ID)
    return 204;
  const text = m.content?.text;
  const type = m.content?.type;
  if (
    type !== "attachment" &&
    type !== "group" &&
    !(type === "text" && typeof text === "string" && text.trim())
  )
    return 204;
  const pinned = update((db) => {
    const p = db.photonSpace;
    if (
      p &&
      (p.personId !== who.personId ||
        p.spaceId !== who.spaceId ||
        p.senderId !== who.senderId)
    )
      return false;
    if (
      db.messages.some(
        (x) =>
          x.id === m.id ||
          x.providerId === m.id ||
          x.id === "reply-" + delivery,
      )
    )
      return false;
    if (
      m.parentMessageId &&
      !db.messages.some(
        (x) =>
          x.channel === "photon" &&
          (x.id === m.parentMessageId || x.providerId === m.parentMessageId),
      )
    )
      return false;
    if (!p) db.photonSpace = who;
    return true;
  });
  if (!pinned) return 204;
  const key = "reply-" + delivery;
  if (
    type !== "text" ||
    targetsPrivateMedia(m.parentMessageId) ||
    targetsIntake(text, m.parentMessageId)
  ) {
    const result = await receiveMedia(event);
    if (result)
      await sendPhoton(result.text, key, {
        replyTo: result.replyTo,
        privateKind: "media",
      });
    return 204;
  }
  const input = recordPhotonInbound(event);
  if (!input) return 204;
  const first =
    read().messages.filter((m) => m.direction === "in").length === 1;
  const result = await testReply(input, {
    by: "photon",
    sentAt: m.createdAt,
    photonId: m.id,
    parentMessageId: m.parentMessageId ?? undefined,
  }).catch(
    () => "I couldn’t finish that demo request. Please try a shorter message.",
  );
  const note =
    first &&
    result !== intro &&
    !result.startsWith("Demo family") &&
    !result.startsWith("Web research · ")
      ? "Demo chat · Please use fictional details.\n\n"
      : "";
  await sendPhoton(note + result, key, { replyTo: m.id });
  return 204;
}
