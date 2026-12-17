import { Photon } from "@photon-ai/api";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { config } from "../config";
import { read } from "../store";
import { configuredTester, directImessage, testerTarget } from "./tester-route";
import { sendContactCard, sendIntroduction } from "./contact-card";

const incoming = z.object({
  data: z.object({
    object: z.object({
      parentMessageId: z.null().optional(),
      addressedTo: z
        .object({
          id: z.string(),
          projectId: z.string(),
          platform: z.literal("imessage"),
          kind: z.literal("agent"),
          handle: z.string(),
        })
        .nullish(),
      timestamps: z.object({ receivedAt: z.iso.datetime({ offset: true }) }),
      content: z.object({
        type: z.literal("text"),
        text: z.string().trim().min(1),
      }),
    }),
  }),
});
const cardRequest =
  /^(?:(?:hey |hi )?florence[,! ]+)?(?:(?:can|could|would) you |(?:can|could) i (?:get|have) )?(?:please )?(?:(?:send|share|resend|show|give)(?: me)? )?(?:your |florence[’']s |the )?(?:contact card|vcard)(?: with me)?(?: please)?[?.!]*$/i;
const greeting = /^(?:hello|hi|hey|start)(?: there| florence)?[?!. 👋]*$/iu;
const digest = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");
const fresh = (at: number) =>
  Date.now() - 300_000 <= at && at <= Date.now() + 30_000;

// A shared number alone doesn't identify a conversation. The assignment
// binds both handles, and receivedAt identifies the opt-in text. createdAt
// can be several seconds later, so never use it as an approximate match.
async function assignment(handle: string, line: string) {
  const { apiKey, projectId } = config.photon;
  const { projects } = new Photon({
    headers: {
      Authorization: "Bearer " + apiKey,
      "Photon-Version": "2026-07-01",
    },
    timeoutMs: 4000,
    retry: false,
    telemetry: false,
    fetch: (input, init) =>
      fetch(input, { ...init, redirect: "error", cache: "no-store" }),
  });
  const signal = AbortSignal.timeout(5000);
  let pageToken: string | undefined;
  do {
    const page = await projects.platforms.imessage.assignments.list(
      {
        path: { projectId },
        query: { pageSize: 200, ...(pageToken ? { pageToken } : {}) },
      },
      { signal },
    );
    for (const a of page.assignments) {
      if (
        a.platform === "imessage" &&
        a.projectId === projectId &&
        !a.releasedAt &&
        a.handle === handle &&
        a.assignedPhoneNumber === line &&
        a.optIn?.state === "received"
      )
        return Date.parse(a.optIn.receivedAt ?? "");
    }
    pageToken = page.nextPageToken;
  } while (pageToken && !signal.aborted);
}

const oldPairs = new Set<string>();
function rememberOldPair(pair: string) {
  // Only skip the automatic check. An explicit request always revalidates.
  if (oldPairs.size >= 256) oldPairs.clear();
  oldPairs.add(pair);
}

// Runs inside the signed webhook only. A welcome grants no access to the
// owner or tester. Return true only for text handled entirely here.
export async function welcomeContact(
  payload: unknown,
  delivery: string | null,
): Promise<boolean> {
  const { apiKey, projectId, webhookSecret, mock } = config.photon;
  if (
    process.env.KUEBIKO_WELCOME !== "1" ||
    process.env.FAMILY_OFFLINE === "1" ||
    mock ||
    !apiKey ||
    !webhookSecret ||
    !/^[\w-]{1,180}$/.test(projectId) ||
    !delivery ||
    !/^[\w-]{1,180}$/.test(delivery)
  )
    return false;
  const m = directImessage(payload, projectId, Date.now());
  const message = incoming.safeParse(payload).data?.data.object;
  if (!m || !message) return false;
  const addressee = message.addressedTo;
  if (
    addressee &&
    (addressee.id !== m.receivedBy.id ||
      addressee.projectId !== projectId ||
      addressee.handle !== m.receivedBy.handle)
  )
    return false;
  const received = Date.parse(message.timestamps.receivedAt);
  const text = message.content.text;
  if (
    !fresh(received) ||
    /^(?:stop|unsubscribe|opt out|end|quit|cancel|unpair)\b/i.test(text)
  )
    return false;
  const explicit = cardRequest.test(text);
  const target = {
    personId: m.sentBy.id,
    senderId: m.receivedBy.id,
    spaceId: m.space.id,
    line: m.receivedBy.handle,
  };
  const pair = digest(
    projectId,
    target.personId,
    target.senderId,
    target.spaceId,
  );
  const dir = path.join(config.dataDir, "phone-welcome");
  const firstClaim = path.join(dir, pair);
  const source = digest(m.id);
  let handled = false;

  try {
    if (!explicit && oldPairs.has(pair)) return false;
    const db = read(),
      pin = db.photonSpace;
    const owner =
      pin?.spaceId === target.spaceId &&
      pin.personId === target.personId &&
      pin.senderId === target.senderId;
    if (
      pin &&
      !owner &&
      (pin.spaceId === target.spaceId || pin.personId === target.personId)
    )
      return false;
    const tester = configuredTester();
    const demo = tester && testerTarget(payload, projectId, tester, Date.now());
    if (tester && m.sentBy.handle === tester.handle && !demo) return false;
    // Keep the original request in the normal pipeline for an authorized
    // household or tester. A new assignment by itself is welcome-only.
    const onlyWelcome =
      greeting.test(text) ||
      explicit ||
      (!!pin && !owner && !demo) ||
      (!!demo &&
        /^(?:help|demo|test|what can you do)(?: there| florence)?[?!. ]*$/i.test(
          text,
        ));
    // A redelivery of a consumed greeting must not become a second ordinary
    // reply. The marker contains only a digest of the original message ID.
    const welcomed = fs.existsSync(firstClaim);
    if (welcomed) {
      if (fs.readFileSync(firstClaim, "utf8") === source) return onlyWelcome;
      if (!explicit) return false;
    }
    const prior =
      owner &&
      db.messages.some((x) => x.channel === "photon" && x.direction === "in");
    if (prior && !explicit) return false;
    const at = await assignment(m.sentBy.handle, target.line);
    if (!at || !fresh(received) || at > received) return false;
    const first = !prior && !welcomed && at === received;
    if (!first && !fresh(at)) rememberOldPair(pair);
    if (!first && !explicit) return false;

    // Keep these service receipts separate from prompts, approvals and
    // private history. Neither the number nor the incoming text is saved.
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const key = first ? pair : digest(pair, m.id);
    const file = path.join(dir, key);
    try {
      fs.writeFileSync(file, source, { flag: "wx", mode: 0o600 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST")
        return onlyWelcome && fs.readFileSync(file, "utf8") === source;
      throw e;
    }
    handled = onlyWelcome;
    const ready = () =>
      fresh(received) &&
      process.env.KUEBIKO_WELCOME === "1" &&
      process.env.FAMILY_OFFLINE !== "1" &&
      !config.photon.mock &&
      config.photon.projectId === projectId &&
      config.photon.webhookSecret === webhookSecret &&
      config.photon.apiKey === apiKey &&
      fs.readFileSync(file, "utf8") === source;

    const description = demo
      ? "This demo uses a fictional family. Try asking “What’s coming up for Maya?”"
      : owner
        ? "I can help with reminders, appointments, and family plans."
        : "I help families keep track of appointments and reminders. This chat isn’t connected to a family yet.";
    const intro = first
      ? await sendIntroduction(
          target,
          "hello-" + key,
          "Hi, I’m Florence 🌼 " + description + " You can save my card here.",
          ready,
        )
      : undefined;
    const card = await sendContactCard(target, "contact-" + key, ready);
    const fallback =
      card === "unsupported"
        ? await sendIntroduction(
            target,
            "save-" + key,
            "The card didn’t go through. Tap the number at the top of this chat to save me as Florence.",
            ready,
          )
        : undefined;
    fs.writeFileSync(
      file + ".json",
      JSON.stringify({ intro, card, fallback }),
      { flag: "wx", mode: 0o600 },
    );
    return onlyWelcome;
  } catch {
    // Onboarding failure must never lose a task or expose provider errors.
    console.warn("Could not complete the iMessage contact check.");
    return handled;
  }
}
