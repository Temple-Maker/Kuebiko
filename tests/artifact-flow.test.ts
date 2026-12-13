import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SendMessageRequest } from "@photon-ai/api";
import { chromium } from "playwright-core";
import { beforeEach, expect, it, vi } from "vitest";
import { POST as webChat } from "@/app/api/chat/route";
import { POST } from "@/app/api/photon/webhook/route";
import * as renderer from "@/lib/artifacts/render";
import * as model from "@/lib/autonomy/model";
import { config } from "@/lib/config";
import { read, update } from "@/lib/store";
import * as tracing from "@/lib/tracing";

const secret = randomBytes(24);
const pin = { spaceId: "direct", senderId: "agent", personId: "human" };
const projectId = "synthetic";
const usage = { input_tokens: 120, output_tokens: 40 };
const notes = ["Aster workshop starts at noon.", "Lee will bring maps.", "Jo will arrange chairs."];
const chrome = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  chromium.executablePath(),
].find((candidate) => candidate && fs.existsSync(candidate));

// Exercise the real attachment adapter, including its claims and receipt checks.
const uploadAttachment = vi.fn(async ({ body }: { body: File }) => ({
  id: "uploaded", projectId, contentType: body.type, filename: body.name, sizeBytes: body.size,
}));
const sendMessage = vi.fn(async ({ body }: { body: SendMessageRequest }) => {
  const origin = { projectId, platform: "imessage" };
  return {
    ...origin, id: randomUUID(), status: "dispatched", deletedAt: null,
    parentMessageId: body.parentMessageId, content: body.content,
    space: { ...origin, id: pin.spaceId, kind: "direct", participantIds: [pin.personId, pin.senderId] },
    sentBy: { ...origin, id: pin.senderId, kind: "agent" },
  };
});
vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = { uploadAttachment, sendMessage };
  },
}));

beforeEach(() => {
  const { photon, dataDir } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-pdf-flow-"));
  const network = vi.fn().mockRejectedValue(Error("Unexpected network request"));
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T20:00:00Z"));
  vi.stubEnv("DATA_DIR", dir);
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("OPENAI_API_KEY", "synthetic");
  vi.stubEnv("FAMILY_OFFLINE", "0");
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("KUEBIKO_ARTIFACTS", "1");
  config.dataDir = dir;
  config.photon = {
    projectId, mock: false, spaceId: pin.spaceId, apiKey: "synthetic",
    webhookSecret: "whsec_" + secret.toString("base64"),
  };
  update((db) => { db.photonSpace = pin; });
  uploadAttachment.mockReset();
  sendMessage.mockReset();
  vi.spyOn(model, "think").mockResolvedValue({
    text: "I suggest adding a lunch break.", usage, args: {}, call: undefined,
  });
  const render = vi.spyOn(renderer, "renderArtifact");
  if (chrome) vi.stubEnv("CHROME_PATH", chrome);
  else render.mockResolvedValue(Buffer.from("%PDF-1.7\nOffline fixture\n%%EOF\n"));
  return () => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    Object.assign(config, { photon, dataDir });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

async function receive(text: string, options: {
  id?: string; parent?: string; person?: string; ageMs?: number; tamper?: boolean;
} = {}) {
  const id = options.id ?? randomUUID();
  const person = options.person ?? pin.personId;
  const createdAt = new Date(Date.now() - (options.ageMs ?? 0)).toISOString();
  const body = JSON.stringify({
    type: "message.received",
    data: { projectId, object: {
      id, createdAt, parentMessageId: options.parent, platform: "imessage",
      timestamps: { receivedAt: createdAt },
      space: { id: pin.spaceId, kind: "direct", participantIds: [person, pin.senderId] },
      receivedBy: { id: pin.senderId, kind: "agent" },
      sentBy: { id: person, kind: "human" },
      content: { type: "text", format: "plain", text },
    } },
  });
  const event = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret).update([event, timestamp, body].join(".")).digest("base64");
  const response = await POST(new Request("https://app.invalid/api/photon/webhook", {
    method: "POST", body: options.tamper ? body + " " : body,
    headers: { "webhook-id": event, "webhook-timestamp": timestamp, "webhook-signature": "v1," + signature },
  }));
  expect(response.status).toBe(options.tamper ? 401 : 200);
  return id;
}

function plan(overrides: Record<string, string> = {}) {
  const args = {
    mode: "create", title: "", summary: "1", heading1: "Next steps", items1: "3,2",
    heading2: "", items2: "", heading3: "", items3: "", heading4: "", items4: "", ...overrides,
  };
  vi.mocked(model.think).mockResolvedValueOnce({
    text: "", usage, args,
    call: { type: "function_call", name: "create_document", call_id: randomUUID(), arguments: JSON.stringify(args) },
  });
}

const request = "Could you put together a meeting brief for me?";
const inline = "Please make a meeting brief: " + notes.join(" ");
const documentPlans = () => vi.mocked(model.think).mock.calls.filter(([, , tools]) =>
  tools.some((tool) => tool.name === "create_document"));

async function askForNotes() {
  plan({ mode: "ask", summary: "", heading1: "", items1: "" });
  await receive(request);
  expect(uploadAttachment).not.toHaveBeenCalled();
  const question = read().messages.at(-1);
  expect(question).toMatchObject({ direction: "out", text: expect.stringMatching(/meeting brief.*\?/i),
    providerId: expect.any(String) });
  return question!.providerId!;
}

it("resumes a brief on the signed reply, sends it once and traces only aggregate fields", async () => {
  const observe = vi.spyOn(tracing, "observe");
  const parent = await askForNotes();
  plan();
  const id = await receive(notes.join(" "), { parent });
  // A new webhook delivery ID with the same provider message is still a replay.
  await receive(notes.join(" "), { parent, id });
  expect(model.think).toHaveBeenCalledTimes(2);
  expect(renderer.renderArtifact).toHaveBeenCalledExactlyOnceWith({
    kind: "brief", title: "Meeting brief", summary: notes[0],
    sections: [{ heading: "Next steps", items: [notes[2], notes[1]] }],
  });
  expect(uploadAttachment).toHaveBeenCalledTimes(1);
  const file = uploadAttachment.mock.calls[0][0].body;
  expect(file.name).toBe("brief.pdf");
  expect(file.type).toBe("application/pdf");
  const bytes = Buffer.from(await file.arrayBuffer());
  expect(bytes.subarray(0, 5).toString()).toBe("%PDF-");
  if (chrome) expect(bytes.toString("latin1")).toContain("/MediaBox");
  expect(sendMessage).toHaveBeenCalledTimes(3);
  expect(sendMessage.mock.calls[1][0].body).toEqual({
    spaceId: pin.spaceId, senderId: pin.senderId, parentMessageId: id,
    content: { type: "attachment", attachmentId: "uploaded" },
  });
  const outbound = read().messages.filter((m) => m.direction === "out");
  expect(outbound[1]).toMatchObject({
    privateKind: "artifact", text: "[Private PDF]", replyTo: id, providerId: expect.any(String),
  });
  expect(outbound[2].text).toMatch(/sent.*meeting brief.*PDF/i);
  expect(JSON.stringify(outbound)).not.toMatch(/Aster|bring maps|chairs|%PDF-|\/api\/artifacts/);

  // Inspect both the span options and the callback result. A negative
  // string search alone would miss encoded PDF bytes or an extra tool input.
  const sessions = observe.mock.calls.map(([opts]) => opts.sessionId);
  expect(sessions[1]).toMatch(/^document_[a-f0-9]{12}$/);
  expect(sessions[2]).toBe(sessions[1]);
  expect(observe.mock.calls).toEqual(["plan", "plan", "result"].map((event) => [
    { name: "assistant.document_" + event, type: "tool", sessionId: expect.stringMatching(/^document_[a-f0-9]{12}$/) },
    expect.any(Function),
  ]));
  const planning = { kind: "brief", inputTokens: usage.input_tokens, outputTokens: usage.output_tokens };
  expect(await Promise.all(observe.mock.results.map((span) => span.value))).toEqual([
    planning, planning, { kind: "brief", outcome: "accepted" },
  ]);
}, 30_000);

it("resolves 'both notes' and keeps the correction without admitting an assistant suggestion", async () => {
  await receive("The unrelated field trip leaves on Friday.");
  await receive("The workshop starts at ten. " + notes[1]);
  await receive("Actually, the workshop starts at noon.");
  plan({ summary: "3", items1: "2" });
  await receive("Could you turn both notes into a one-pager?");
  const [, input, tools] = vi.mocked(model.think).mock.calls.at(-1)!;
  expect(tools.map((tool) => tool.name)).toEqual(["create_document"]);
  expect(input).toEqual([{ role: "user", content: JSON.stringify({
    kind: "onepager", statements: [
      { number: 1, text: "The workshop starts at ten." },
      { number: 2, text: notes[1] },
      { number: 3, text: "Actually, the workshop starts at noon." },
    ],
  }) }]);
  expect(renderer.renderArtifact).toHaveBeenCalledExactlyOnceWith({
    kind: "onepager", title: "At a glance", summary: "Actually, the workshop starts at noon.",
    sections: [{ heading: "Next steps", items: [notes[1]] }],
  });
  expect(uploadAttachment.mock.calls[0][0].body.name).toBe("onepager.pdf");
}, 30_000);

it.each(["human note", "assistant reply"])(
  "binds 'this' to the earlier %s without including newer unrelated notes",
  async (target) => {
    const first = await receive(notes.join(" "));
    const reply = read().messages.at(-1)?.providerId;
    expect(reply).toEqual(expect.any(String));
    await receive("The field trip leaves on Friday. Bring a jacket.");
    plan();
    const id = await receive("Could you make a one-pager from this?", {
      parent: target === "human note" ? first : reply,
    });
    expect(documentPlans()).toHaveLength(1);
    expect(JSON.stringify(documentPlans()[0][1])).not.toMatch(/field trip|jacket|lunch break/);
    expect(renderer.renderArtifact).toHaveBeenCalledExactlyOnceWith({
      kind: "onepager", title: "At a glance", summary: notes[0],
      sections: [{ heading: "Next steps", items: [notes[2], notes[1]] }],
    });
    expect(read().messages.find((m) => m.privateKind === "artifact")).toMatchObject({
      replyTo: id, providerId: expect.any(String),
    });
  },
  30_000,
);

it("asks for notes when 'this' points to an unknown message", async () => {
  await receive(notes.join(" "));
  plan();
  await receive("Could you put this in a PDF?", { parent: "unknown" });
  expect(JSON.stringify(documentPlans().map(([, input]) => input))).not.toMatch(/Aster|bring maps|chairs/);
  expect(renderer.renderArtifact).not.toHaveBeenCalled();
  expect(uploadAttachment).not.toHaveBeenCalled();
  expect(read().messages.at(-1)).toMatchObject({
    direction: "out", text: expect.stringMatching(/(?:include|notes|one-pager).*\?/i),
  });
});

it.each(["phone", "web chat"])(
  "does not use preferences forgotten in %s when a PDF request targets the original message",
  async (channel) => {
    const parent = await receive("I like short walks. I usually bring a picnic and a map. I enjoy birding.");
    const text = "Please forget my preferences.";
    if (channel === "phone") await receive(text);
    else {
      const response = await webChat(new Request("https://app.invalid/api/chat", {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }),
      }));
      expect(response.status).toBe(200);
    }
    expect(read().messages.at(-1)?.text).toMatch(/cleared|forgotten/i);
    plan();
    await receive("Could you make a PDF from this?", { parent });
    expect(JSON.stringify(documentPlans().map(([, input]) => input))).not.toMatch(/short walks|picnic|birding/);
    expect(renderer.renderArtifact).not.toHaveBeenCalled();
    expect(uploadAttachment).not.toHaveBeenCalled();
  },
);

it.each(["unrelated", "expired"])(
  "does not treat a fresh reply to an %s question as notes for a pending brief",
  async (condition) => {
    const parent = await askForNotes();
    if (condition === "expired") vi.setSystemTime(Date.now() + 300_000);
    await receive(notes.join(" "), { parent: condition === "expired" ? parent : "unrelated" });
    expect(documentPlans()).toHaveLength(1);
    expect(renderer.renderArtifact).not.toHaveBeenCalled();
    expect(uploadAttachment).not.toHaveBeenCalled();
  },
);

it("does not treat a delayed message written before the question as an answer", async () => {
  await askForNotes();
  vi.setSystemTime(Date.now() + 1000);
  await receive(notes.join(" "), { ageMs: 5000 });
  expect(documentPlans()).toHaveLength(1);
  expect(renderer.renderArtifact).not.toHaveBeenCalled();
  expect(uploadAttachment).not.toHaveBeenCalled();
});

it("lets the user switch topics instead of turning a new goal into notes", async () => {
  await askForNotes();
  const goal = "Actually let’s plan a hike tomorrow. We can invite two friends.";
  await receive(goal);
  expect(documentPlans()).toHaveLength(1);
  expect(vi.mocked(model.think).mock.calls.at(-1)?.[1].at(-1)).toEqual({ role: "user", content: goal });
  expect(uploadAttachment).not.toHaveBeenCalled();
});

it("ignores an invalid signature or unpaired person and cannot attach for an expired request", async () => {
  await receive(inline, { tamper: true });
  await receive(inline, { person: "someone-else" });
  expect(read().messages).toHaveLength(0);
  expect(model.think).not.toHaveBeenCalled();
  await receive(inline, { ageMs: 300_000 });
  expect(documentPlans()).toHaveLength(0);
  expect(renderer.renderArtifact).not.toHaveBeenCalled();
  expect(uploadAttachment).not.toHaveBeenCalled();
});

it("does not render or send when the model selects a nonexistent statement twice", async () => {
  plan({ items1: "2,99" });
  plan({ items1: "2,99" });
  await receive(inline);
  expect(model.think).toHaveBeenCalledTimes(2);
  expect(renderer.renderArtifact).not.toHaveBeenCalled();
  expect(uploadAttachment).not.toHaveBeenCalled();
  expect(read().messages.at(-1)?.text).toMatch(/\?/);
});

it("does not claim delivery or send a second PDF after an uncertain attachment send", async () => {
  plan();
  sendMessage.mockRejectedValueOnce(new Error("Timeout after sending Aster workshop"));
  const id = await receive(inline);
  await receive(inline, { id });
  expect(model.think).toHaveBeenCalledTimes(1);
  expect(uploadAttachment).toHaveBeenCalledTimes(1);
  expect(sendMessage.mock.calls.map(([{ body }]) => body.content.type)).toEqual(["attachment", "text"]);
  const outbound = read().messages.filter((m) => m.direction === "out");
  expect(outbound[0]).toMatchObject({ replyTo: id, privateKind: "artifact" });
  expect(outbound[0].providerId).toBeUndefined();
  expect(outbound[1].text).toMatch(/couldn.t confirm|unconfirmed|not sure/i);
  expect(outbound[1].text).not.toMatch(/Aster|Timeout|https?:|\/api\/artifacts/);
}, 30_000);
