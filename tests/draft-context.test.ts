import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { draftContext, missingDraftAddress, recentDraft, repeatDraft } from "@/lib/autonomy/draft-context";
import { personal } from "@/lib/personal";
import type { Context } from "@/lib/autonomy/state";
import { config } from "@/lib/config";
import { read, update, type Message } from "@/lib/store";

const pin = { personId: "writer", spaceId: "direct", senderId: "florence" };
const projectId = "synthetic";
const request = "Can you draft an email for me to send to my friend?";
const question = "Sure. What would you like the email to say?";
const topic = "It’s just an email regarding a dinner reservation that I had to cancel last week. Wanted to apologize to them.";
const subject = "Sorry about dinner";
const body = "Hi [Name],\n\nI’m sorry I had to cancel dinner last week.\n\nBest,\n[Your Name]";
const draft = "Subject: " + subject + "\n\n" + body;
const names = "My name is Alex. His name is Taylor.";
const revised = body.replace("[Name]", "Taylor").replace("[Your Name]", "Alex");
const show = "Can you send me the updated email?";
const send = "The email you just drafted above - please send it to Taylor - his email is taylor@example.org";

beforeEach(() => {
  const { dataDir, photon } = config;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-draft-"));
  config.dataDir = tmp;
  config.photon = {
    projectId, mock: false, spaceId: pin.spaceId,
    apiKey: "offline", webhookSecret: "offline",
  };
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T22:00:00Z"));
  const network = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", network);
  update((db) => { db.photonSpace = pin; });
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, { dataDir, photon });
    fs.rmSync(tmp, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

function add(direction: Message["direction"], text: string, channel: Message["channel"] = "photon"): Context {
  vi.setSystemTime(Date.now() + 1_000);
  const id = randomUUID();
  const at = new Date().toISOString();
  update(({ messages }) => {
    const previous = messages.findLast((m) => m.channel === channel);
    messages.push({
      channel, direction, id, text, at,
      ...(channel !== "photon" ? {} : direction === "in"
        ? { photonOrigin: { ...pin, projectId, sentAt: at } }
        : { providerId: randomUUID(), replyTo: previous?.id, mocked: false }),
    });
  });
  return channel === "photon" ? { by: "photon", photonId: id, sentAt: at } : { by: "web" };
}

function write(content = draft) {
  const root = add("in", request);
  add("out", question);
  add("in", topic);
  add("out", content);
  return root.photonId!;
}

it("continues from the signed root or a connected reply, and includes the current turn once", () => {
  add("in", "I prefer museums.");
  add("out", "How about a museum?");
  const root = add("in", request);
  expect(draftContext(request, root)?.input).toEqual([{ role: "user", content: request }]);
  add("out", question);
  const reply = read().messages.at(-1)!;
  const answer = add("in", topic);
  const expected = [
    { role: "user", content: request },
    { role: "assistant", content: question },
    { role: "user", content: topic },
  ];
  for (const parentMessageId of [root.photonId, reply.providerId])
    expect(draftContext(topic, { ...answer, parentMessageId })?.input).toEqual(expected);
  add("out", draft);
  const edit = add("in", names);
  expected.push({ role: "assistant", content: draft }, { role: "user", content: names });
  expect(draftContext(names, { ...edit, parentMessageId: root.photonId })?.input).toEqual(expected);
  const context = draftContext(show, add("in", show));
  expect(context?.input).toEqual([...expected, { role: "user", content: show }]);
  expect(context?.instruction).toMatch(/complete draft inline/);
  expect(context?.instruction).toMatch(/never use tools/i);
  expect(repeatDraft(context!.input)).toBeUndefined();
});

it("keeps the brief across an extra question about names and repeats the corrected email verbatim", () => {
  const root = add("in", request);
  add("out", "Sure — what would you like the email to say?");
  add("in", topic);
  const more = "Absolutely — what’s your friend’s name so I can personalize the greeting and signature?";
  add("out", more);
  const ctx = { ...add("in", names), parentMessageId: root.photonId };
  const writing = draftContext(names, ctx);
  expect(writing?.input.slice(-3).map((m) => m.content)).toEqual([topic, more, names]);
  expect(writing?.instruction).toContain("Never ask for names");
  expect(writing?.instruction).toContain("\nSubject: ");
  const complete = "Subject: " + subject + "\n\n" + revised;
  add("out", complete);
  const inline = draftContext(show, add("in", show));
  expect(repeatDraft(inline!.input)).toBe(complete);
  add("out", complete);
  expect(recentDraft(send, add("in", send))).toEqual({ subject, body: revised });
});

it.each([
  draft,
  "Subject: " + subject + "\n\n" + revised.replace("Taylor", "Jordan"),
  "Subject: " + subject + "\n\n" + revised.replace("Alex", "Jordan"),
  "Subject: " + subject + "\n\nHi Taylor,\n\nSorry!",
])("does not repeat a placeholder, missed name edit or incomplete version", (reply) => {
  write();
  add("in", names);
  add("out", reply);
  const context = draftContext(show, add("in", show));
  expect(repeatDraft(context!.input)).toBeUndefined();
});

it("recovers a signed draft across two old missed replies without passing wrappers, offers or recipient data", () => {
  const root = write("Here’s a draft:\n\n**Subject:** " + subject + "\n\n" + body +
    "\n\nIf you want, I can make it a bit warmer.");
  add("in", names);
  add("out", "Nice to meet you, Alex. Got it — Taylor too.");
  const inline = draftContext(show, add("in", show));
  expect(inline?.input.map((turn) => turn.content)).toContain(names);
  expect(JSON.stringify(inline)).not.toContain("Nice to meet");
  add("out", "Which updated email did you mean?");
  const ctx = add("in", send);
  const before = read();
  expect(draftContext(send, ctx)).toBeUndefined();
  expect(recentDraft(send, ctx)).toEqual({ subject, body: revised });
  expect(recentDraft(send, { ...ctx, parentMessageId: root })).toEqual({ subject, body: revised });
  expect(read()).toEqual(before);
});

it("extracts only the latest full version, preserving paragraphs and leaving unfilled blanks for review", () => {
  write();
  add("in", names);
  add("out", "Subject: A new subject\n\n" + revised + "\n\nWant me to make this shorter?");
  expect(recentDraft(send, add("in", send))).toEqual({ subject: "A new subject", body: revised });
  write();
  expect(recentDraft(send, add("in", send))).toEqual({ subject, body });
});

it("uses signed corrections for unfilled greeting and signature only, never names from the address request", () => {
  write();
  add("in", names);
  add("out", draft.replace("cancel dinner", "cancel dinner with [Name]"));
  expect(recentDraft(send, add("in", send))).toEqual({
    subject, body: revised.replace("cancel dinner", "cancel dinner with [Name]"),
  });
});

it("shows a signed-off email exactly as drafted, including a simple name-only signoff", () => {
  const text = "Subject: " + subject + "\n\n" + revised.replace("Best,\n", "");
  write(text);
  const context = draftContext(show, add("in", show));
  expect(repeatDraft(context!.input)).toBe(text);
});

it.each(["Tell me about Seattle", "Yes", "Cancel my dinner reservation", "Check my inbox"])(
  "doesn't turn an unrelated reply into a writing brief: %s", (text) => {
    add("in", request);
    add("out", question);
    expect(draftContext(text, add("in", text))).toBeUndefined();
  },
);

it.each([
  revised.replace("Taylor", "Jordan"),
  revised.replace("Alex", "Casey"),
  revised + "\n\nLet’s do something else.",
  "Hi Taylor,\n\nI'm sorry I missed dinner.",
])("declines a review for a wrong name or incomplete revision without looking further back", (content) => {
  write();
  add("in", names);
  add("out", "Subject: Update\n\n" + content);
  expect(recentDraft(send, add("in", send))).toBeUndefined();
});

it("keeps web edits local and starts a new brief without old names or other chats", () => {
  write();
  expect(draftContext(show, add("in", show, "console"))).toBeUndefined();
  add("in", "Can you help me write an email?", "console");
  add("out", "What’s it about?", "console");
  add("in", "Thank Jordan for hosting Friday.", "console");
  add("out", "Subject: Thanks\n\nHey Jordan,\n\nThank you for Friday.", "console");
  const change = "Actually, her name’s Jordyn.";
  const input = draftContext(change, add("in", change, "console"))?.input;
  expect(input?.at(-1)?.content).toBe(change);
  expect(JSON.stringify(input)).not.toMatch(/dinner|Taylor/);
  const next = "Please write a letter to the editor.";
  expect(draftContext(next, add("in", next, "console"))?.input).toEqual([{ role: "user", content: next }]);
  expect(recentDraft(send, add("in", send, "console"))).toBeUndefined();
});

it.each(["photon", "console"] as const)("shows a named draft from %s but never imports a sendable draft", async source => {
  vi.stubEnv("APP_TOKEN", "protected-test-chat");
  const destination = source === "photon" ? "console" : "photon";
  const text = source === "photon" ? "Show me the draft from my phone" : "Show my draft from the web chat";
  add("in", request, source);
  add("out", question, source);
  add("in", topic, source);
  add("out", draft, source);
  const reply = await personal(text, add("in", text, destination));
  expect(reply).toBe(draft);
  add("out", reply!, destination);
  expect(recentDraft(send, add("in", send, destination))).toBeUndefined();
});

it.each(["private", "unpaired", "expired", "forgotten", "unprotected", "addressed"])(
  "does not transfer a %s phone draft", async reason => {
    vi.stubEnv("APP_TOKEN", "protected-test-chat");
    write();
    if (reason === "private") update(db => { db.messages.at(-1)!.privateKind = "media"; });
    if (reason === "unpaired") update(db => { db.photonSpace!.personId = "another"; });
    if (reason === "expired") vi.setSystemTime(Date.now() + 30 * 60_000);
    if (reason === "forgotten") add("in", "Forget my preferences", "console");
    if (reason === "unprotected") vi.stubEnv("APP_TOKEN", "");
    if (reason === "addressed") add("in", send);
    const text = "Show me the draft from my phone";
    const reply = await personal(text, add("in", text, "console"));
    expect(reply).toContain("couldn’t find");
    expect(reply).not.toMatch(/dinner|@/i);
  },
);

it.each(["Send it", "Yes", "Send email", "Show me my latest email", "Make a reservation",
  "Update my profile", "Call my friend", "Can you send me the updated email and forward it to Sam?",
  "I prefer quiet places", "Please check my inbox", "Can you write a note to x@example.org?",
  "Draft an email and send it to Taylor", "Which email is pending approval?"])(
  "does not treat %s as an inline writing request", (text) => {
    write();
    expect(draftContext(text, add("in", text))).toBeUndefined();
  },
);

it.each(["Please forget that", "Tell me about Portland", "Answer: private", "Read my email",
  "My name is Alex at 123 Cedar Street.", "My name is Alex, alex@example.org"])(
  "does not recover a draft through an unrelated or private turn like %s", (text) => {
    write();
    add("in", text);
    add("out", "Got it.");
    expect(recentDraft(send, add("in", send))).toBeUndefined();
  },
);

it("cuts off both channels on forgetting and rejects missing, stale or superseded current messages", () => {
  write();
  add("in", "Please forget my preferences", "console");
  expect(draftContext(show, add("in", show))).toBeUndefined();
  write();
  vi.setSystemTime(Date.now() + 30 * 60_000);
  expect(recentDraft(send, add("in", send))).toBeUndefined();
  write();
  const ctx = add("in", show);
  expect(draftContext("Show me the updated version", ctx)).toBeUndefined();
  expect(draftContext(show, { ...ctx, photonId: "not-current" })).toBeUndefined();
  vi.setSystemTime(Date.now() + 5 * 60_000);
  expect(draftContext(show, ctx)).toBeUndefined();
  write();
  const old = add("in", send);
  add("in", send);
  expect(recentDraft(send, old)).toBeUndefined();
});

it("rejects a parent outside this brief, an ambiguous key, a local row ID or the current ID", () => {
  const older = write();
  write();
  const reply = read().messages.at(-1)!;
  const ctx = add("in", send);
  for (const parentMessageId of [older, "unknown", "", reply.id, ctx.photonId])
    expect(recentDraft(send, { ...ctx, parentMessageId })).toBeUndefined();
  update(({ messages }) => { messages[0].id = reply.providerId!; });
  expect(recentDraft(send, { ...ctx, parentMessageId: reply.providerId })).toBeUndefined();
});

it.each(["personId", "spaceId", "senderId", "projectId", "sentAt"] as const)(
  "rejects unverified or mismatched earlier %s", (field) => {
    write();
    update(({ messages }) => { messages[2].photonOrigin![field] = "unrelated"; });
    expect(recentDraft(send, add("in", send))).toBeUndefined();
  },
);

it.each([
  { failed: true }, { mocked: true }, { providerId: undefined }, { replyTo: "unrelated" },
  { privateKind: "media" }, { notification: { runId: "test", purpose: "approval" } },
  { text: "From: someone\n" + draft }, { text: "To: friend@example.org\n" + draft },
  { text: "Primitive test inbox\n" + draft }, { text: draft + "\n\n" + draft },
] satisfies Partial<Message>[])("rejects unsafe evidence %o", (change) => {
  write();
  update(({ messages }) => { Object.assign(messages.at(-1)!, change); });
  expect(recentDraft(send, add("in", send))).toBeUndefined();
});

it("does not silently use the original draft while a non-name edit is pending", () => {
  write();
  const change = "Could you make it shorter?";
  expect(draftContext(change, add("in", change))?.input.at(-1)?.content).toBe(change);
  add("out", "Got it.");
  expect(recentDraft(send, add("in", send))).toBeUndefined();
});

const shortAnswer = "His email is taylor@example.org";

function askAddress() {
  const text = "Please send it to Taylor.";
  const prompt = missingDraftAddress(text, add("in", text));
  expect(prompt).toBe("What’s the best email address for Taylor?");
  add("out", prompt!);
  return read().messages.at(-1)!.providerId!;
}

it("reserves space just for the verified address exchange without enlarging the writing history", () => {
  const complete = "Subject: " + subject + "\n\n" + revised;
  write(complete);
  for (let i = 0; i < 4; i++) {
    add("in", show);
    add("out", complete);
  }
  const parentMessageId = askAddress();
  const ctx = { ...add("in", shortAnswer), parentMessageId };
  expect(recentDraft(shortAnswer, ctx)).toEqual({ subject, body: revised });
  expect(draftContext(shortAnswer, ctx)).toBeUndefined();
  expect(
    recentDraft(shortAnswer, { ...ctx, parentMessageId: "wrong" }),
  ).toBeUndefined();
  expect(recentDraft("taylor@example.org", ctx)).toBeUndefined();
});

it.each([
  "missing",
  "stale",
  "unaccepted",
  "changed question",
  "changed request",
  "other recipient",
  "interrupted",
])(
  "binds a natural address answer to only the current verified question (%s)",
  (change) => {
    write("Subject: " + subject + "\n\n" + revised);
    if (change !== "missing") askAddress();
    if (change === "stale") vi.setSystemTime(Date.now() + 300_000);
    if (change === "interrupted") add("in", "Wait");
    update(({ messages }) => {
      if (change === "unaccepted") delete messages.at(-1)!.providerId;
      if (change === "changed question")
        messages.at(-1)!.text = "What’s the best email address for Sam?";
      if (change === "changed request")
        messages.at(-2)!.text = "Don't send this.";
      if (change === "other recipient")
        messages.at(-2)!.text = "Send it to Sam.";
    });
    expect(recentDraft(shortAnswer, add("in", shortAnswer))).toBeUndefined();
  },
);
