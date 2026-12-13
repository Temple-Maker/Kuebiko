import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { config } from "@/lib/config";
import { read, update } from "@/lib/store";

// Keep the signature, inbound routing, draft history, approval and dispatch
// checks intact. Only the three outbound transports are synthetic.
vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = {
      sendMessage: async () => ({ id: randomUUID(), status: "dispatched" }),
    };
  },
}));

const secret = randomBytes(32);
const pin = { personId: "parent", senderId: "assistant", spaceId: "direct" };
const projectId = "project";
const from = "pilot@synthetic.primitive.email";
const to = "taylor@example.org";
const request = "Can you draft an email for me to send to my friend?";
const topic =
  "It’s just an email regarding a dinner reservation that I had to cancel last week. Wanted to apologize to them.";
const names = "My name is Alex. His name is Taylor.";
const show = "Can you send me the updated email?";
const handoff =
  "The email you just drafted above - please send it to Taylor - his email is " +
  to;
const subject = "Sorry about dinner last week";
const apology =
  "I’m sorry I had to cancel our dinner reservation last week. I’d love to find another night that works for you.";
const original =
  "Subject: " +
  subject +
  "\n\nHi [Name],\n\n" +
  apology +
  "\n\nThanks,\n[Your Name]";
const body = "Hi Taylor,\n\n" + apology + "\n\nThanks,\nAlex";
const revised = "Subject: " + subject + "\n\n" + body;
const preview = "To: " + to + "\n" + revised + "\n\nShould I send this email?";
const submissions: unknown[] = [];
const prompts: { input: string; tools: unknown[] }[] = [];
const unexpected: string[] = [];
const olderReplies: string[] = [];

// Only produce a revision when the model actually has the draft and both
// names. A deterministic edit or replay of the saved draft works too.
function modelReply(prompt: string, tools: unknown[]) {
  prompts.push({ input: prompt, tools });
  if (prompt.includes(to)) return "Unexpected model handoff.";
  if (olderReplies.length) return olderReplies.shift()!;
  if (
    prompt.includes("Taylor") &&
    prompt.includes("Alex") &&
    prompt.includes(subject) &&
    prompt.includes(apology)
  )
    return revised;
  if (prompt.includes("dinner reservation") && prompt.includes(request))
    return original;
  return "What would you like the email to say?";
}

beforeEach(() => {
  const { dataDir, photon, primitive } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "draft-handoff-"));
  config.dataDir = dir;
  config.photon = {
    mock: false,
    projectId,
    spaceId: pin.spaceId,
    apiKey: "offline",
    webhookSecret: "whsec_" + secret.toString("base64"),
  };
  config.primitive = {
    mock: false,
    from,
    notifyTo: "",
    apiKey: "offline",
    webhookSecret: "offline",
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T20:00:00Z"));
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_DIRECT_EMAIL", "1");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("KUEBIKO_CONTACTS", undefined);
  vi.stubEnv("OPENAI_API_KEY", "offline");
  vi.stubEnv("FAMILY_OFFLINE", "1");
  vi.stubEnv("TRACEROOT_ENABLED", "false");
  submissions.length =
    prompts.length =
    unexpected.length =
    olderReplies.length =
      0;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    if (url === "https://api.openai.com/v1/responses") {
      const { input, tools } = JSON.parse(String(init.body));
      const text = modelReply(JSON.stringify(input), tools);
      return Response.json({
        status: "completed",
        usage: { input_tokens: 10, output_tokens: 20 },
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text }],
          },
        ],
      });
    }
    if (url === "https://api.primitive.dev/v1/send-mail") {
      submissions.push(JSON.parse(String(init.body)));
      return Response.json({
        success: true,
        data: { id: randomUUID(), delivery_status: "delivered" },
      });
    }
    unexpected.push(url);
    throw Error("Offline");
  });
  update((db) => {
    db.photonSpace = pin;
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, photon, primitive });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(unexpected).toEqual([]);
  };
});

async function phone(text: string | undefined, parentMessageId?: string) {
  vi.setSystemTime(Date.now() + 1_000);
  const id = randomUUID();
  const raw = JSON.stringify({
    type: "message.received",
    data: {
      projectId,
      object: {
        id,
        projectId,
        parentMessageId,
        platform: "imessage",
        status: "received",
        createdAt: new Date().toISOString(),
        sentBy: { id: pin.personId, kind: "human" },
        receivedBy: { id: pin.senderId, kind: "agent" },
        space: {
          id: pin.spaceId,
          kind: "direct",
          participantIds: [pin.personId, pin.senderId],
        },
        content:
          text === undefined
            ? { type: "reaction", kind: "native", reaction: "like" }
            : { type: "text", format: "plain", text },
      },
    },
  });
  async function deliver() {
    const delivery = randomUUID();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret)
      .update([delivery, timestamp, raw].join("."))
      .digest("base64");
    const response = await POST(
      new Request("https://app.example/api/photon/webhook", {
        method: "POST",
        body: raw,
        headers: {
          "webhook-id": delivery,
          "webhook-timestamp": timestamp,
          "webhook-signature": "v1," + signature,
        },
      }),
    );
    expect(response.status).toBe(200);
  }
  await deliver();
  return { id, redeliver: deliver };
}

async function ask(text: string, parent?: string) {
  const { id } = await phone(text, parent);
  const reply = read().messages.find(
    (m) => m.direction === "out" && m.replyTo === id,
  );
  expect(reply?.providerId).toBeTruthy();
  expect(submissions).toEqual([]);
  return { id, text: reply!.text, providerId: reply!.providerId! };
}

async function firstDraft() {
  const root = await ask(request);
  expect(root.text).toMatch(/\?$/);
  const first = await ask(topic, root.id);
  expect(first.text).toContain(original);
  return { root, first };
}

async function draftReview() {
  const { root, first } = await firstDraft();
  const calls = prompts.length;
  const edited = await ask(names, root.id);
  expect(edited.text).toContain(revised);
  expect(edited.text).not.toMatch(/\[(?:Your )?Name\]/);
  const inline = await ask(show);
  expect(inline.text).toContain(revised);
  expect(inline.text).not.toContain("Should I send");
  expect(prompts).toHaveLength(calls);
  const review = await ask(handoff);
  expect(review.text).toBe(preview);
  expect(prompts.some((p) => p.input.includes(to))).toBe(false);
  expect(prompts.every((p) => !p.tools.length)).toBe(true);
  return { first, review };
}

it.each(["yes", "like"])(
  "sends only the revised email once after a signed %s on its exact review",
  async (answer) => {
    const { review } = await draftReview();
    const approval = await phone(
      answer === "like" ? undefined : "Yes, please",
      review.providerId,
    );
    expect(submissions).toEqual([
      expect.objectContaining({ from, to, subject, body_text: body }),
    ]);
    if (answer === "like")
      expect(read().messages.find((m) => m.id === approval.id)).toMatchObject({
        reactionTo: review.providerId,
        reactionSource: "webhook",
      });
    await approval.redeliver();
    expect(submissions).toHaveLength(1);
  },
);

it("cannot use an approval on the older placeholder draft to send the corrected email", async () => {
  const { first } = await draftReview();
  await phone("Yes, please send it", first.providerId);
  expect(submissions).toEqual([]);
});

it("recovers a recent older draft when the assistant only acknowledged the name correction", async () => {
  const { root } = await firstDraft();
  // Recreate already-delivered replies from the old writer. The current
  // version fills both names without a model call.
  await ask(names, root.id);
  update((db) => {
    db.messages.at(-1)!.text = "Nice to meet you, Alex.";
  });
  await ask(show);
  update((db) => {
    db.messages.at(-1)!.text = "Which updated email do you mean?";
  });

  // Earlier writing turns provide content only. The handoff, review and
  // approval all have to be fresh, even when the draft itself is older.
  vi.setSystemTime(Date.now() + 6 * 60_000);
  const review = await ask(handoff);
  expect(review.text).toBe(preview);
  await phone("yes");
  expect(submissions).toEqual([
    expect.objectContaining({ from, to, subject, body_text: body }),
  ]);
});

it("never prepares or sends the older draft while the names are still blank", async () => {
  await firstDraft();
  const clarification = await ask(handoff);
  expect(clarification.text).not.toContain("Should I send this email?");
  expect(clarification.text).not.toContain("To: " + to);
  expect(prompts.some((p) => p.input.includes(to))).toBe(false);
  await phone(undefined, clarification.providerId);
  expect(submissions).toEqual([]);
});

it.each([
  "Draft an email to my friend.",
  "Write an email.",
  "Compose an email for a friend.",
])("keeps %s in the writing conversation", async (text) => {
  expect((await ask(text)).text).toBe("What would you like the email to say?");
  expect(prompts).toHaveLength(1);
  expect(prompts[0].tools).toEqual([]);
});

it.each([
  { threaded: false, answer: to, repeats: 0 },
  { threaded: true, answer: to, repeats: 0 },
  { threaded: false, answer: "His email is " + to, repeats: 0 },
  { threaded: true, answer: "His email is " + to, repeats: 0 },
  { threaded: true, answer: "His email is " + to, repeats: 3 },
])(
  "reviews the signed answer $answer (threaded $threaded, $repeats extra exchanges)",
  async ({ threaded, answer, repeats }) => {
    const { root } = await firstDraft();
    expect((await ask(names, root.id)).text).toBe(revised);
    // Six writing exchanges leave exactly one row for the send request.
    // Its question and answer must not push the first draft turn out.
    for (let i = 0; i < repeats; i++)
      expect((await ask(show)).text).toBe(revised);
    const calls = prompts.length;
    const question = await ask("Could you send it to Taylor?");
    expect(question.text).toBe("What’s the best email address for Taylor?");
    const review = await ask(
      answer,
      threaded ? question.providerId : undefined,
    );
    expect(review.text).toBe(preview);
    expect(prompts).toHaveLength(calls);
    await phone("Yes, please", review.providerId);
    expect(submissions).toEqual([
      expect.objectContaining({ from, to, subject, body_text: body }),
    ]);
  },
);

it.each([
  "His email is " + to + " or casey@example.org",
  "His email is " + to + " and cc Casey",
  "Casey’s email is " + to,
  "Maybe " + to,
])(
  "keeps ambiguous address replies out of the planner and any preview (%s)",
  async (answer) => {
    const { root } = await firstDraft();
    await ask(names, root.id);
    const question = await ask("Please send it to Taylor.");
    expect(question.text).toBe("What’s the best email address for Taylor?");
    const calls = prompts.length;
    const result = await ask(answer, question.providerId);
    expect(result.text).not.toMatch(/Should I send|^To:|@/im);
    expect(prompts).toHaveLength(calls);
    await phone(undefined, result.providerId);
    expect(submissions).toEqual([]);
  },
);

it.each([
  "Send it to Taylor and Casey.",
  "Send the updated email to Taylor or Casey at " + to,
  "Send it to " + to + " and casey@example.org",
])(
  "never turns an ambiguous request into a question that a bare address can approve (%s)",
  async (text) => {
    const { root } = await firstDraft();
    await ask(names, root.id);
    const calls = prompts.length;
    const refusal = await ask(text);
    expect(refusal.text).toMatch(/fresh draft/i);
    expect(refusal.text).not.toContain("@");
    const answer = await ask(to, refusal.providerId);
    expect(answer.text).not.toMatch(/Should I send|^To:|@/im);
    expect(prompts).toHaveLength(calls);
    expect(submissions).toEqual([]);
  },
);

it.each(["late", "wrong question", "different person", "altered", "unrelated"])(
  "does not attach an address to a draft after a %s reply",
  async (kind) => {
    const { root } = await firstDraft();
    await ask(names, root.id);
    const q = await ask(
      kind === "different person"
        ? "Send it to Casey"
        : kind === "unrelated"
          ? "What's for dinner?"
          : "Please send it.",
    );
    if (kind === "late") vi.setSystemTime(Date.now() + 301_000);
    if (kind === "altered")
      update((db) => {
        db.messages.at(-1)!.text = "What's their address?";
      });
    const result = await ask(
      to,
      kind === "wrong question" ? root.id : q.providerId,
    );
    expect(result.text).not.toContain("Should I send");
    expect(prompts.some((p) => p.input.includes(to))).toBe(false);
    await phone(undefined, result.providerId);
    expect(submissions).toEqual([]);
  },
);

it("repairs an incomplete email before showing it and keeps a conversational revision", async () => {
  olderReplies.push(
    "What happened?",
    "Subject: Sorry" + "\n\nHi [Name],\nSorry.",
    original,
  );
  const { root } = await firstDraft();
  expect(prompts).toHaveLength(3);
  expect(prompts[2].input).toEqual(prompts[1].input);
  await ask(names, root.id);
  const casual = revised.replace(
    apology,
    "Sorry I canceled dinner last week. I missed seeing you.",
  );
  olderReplies.push(casual);
  expect((await ask("That sounds too formal.")).text).toBe(casual);
  expect((await ask(show)).text).toBe(casual);
  expect((await ask(handoff)).text).toBe(preview.replace(revised, casual));
  expect(prompts).toHaveLength(4);
  expect(prompts.every((p) => !p.tools.length && !p.input.includes(to))).toBe(
    true,
  );
});

it("stops after one format correction without sending anything", async () => {
  await ask(request);
  olderReplies.push("Got it.", "Sure, I can do that.");
  expect((await ask(topic)).text).toContain("Nothing was sent");
  expect(prompts).toHaveLength(3);
  expect(submissions).toEqual([]);
});

it.each([
  "I hope I can make it up to you.",
  "I can make it next Thursday.",
  "Would you like me to book another table?",
  "Let me know if you want me to pick another night.",
])(
  "keeps ordinary dinner plans in the reviewed email: %s",
  async (sentence) => {
    const root = await ask(request);
    const wording = apology + " " + sentence;
    olderReplies.push(original.replace(apology, wording));
    expect((await ask(topic, root.id)).text).toContain(sentence);
    expect((await ask(names, root.id)).text).toBe(
      revised.replace(apology, wording),
    );
    expect((await ask(show)).text).toBe(revised.replace(apology, wording));
    expect((await ask(handoff)).text).toBe(preview.replace(apology, wording));
    expect(prompts).toHaveLength(2);
  },
);
