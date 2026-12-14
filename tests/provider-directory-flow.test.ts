import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { config } from "@/lib/config";
import { lookupProvider } from "@/lib/personal/research";
import { read, update } from "@/lib/store";

// Exercise the signed route and the real directory guards.
// Decision, directory evidence and outbound iMessage delivery use fixtures.
import { think } from "@/lib/autonomy/model";
vi.mock(import("@/lib/autonomy/model"), async (original) => ({
  ...(await original()),
  think: vi.fn(),
  metric: vi.fn(),
}));
function propose(service = "physical therapy", city = "Seattle") {
  const args = { service, city, coverage: "unspecified" };
  return {
    text: "",
    usage: { input_tokens: 50, output_tokens: 16 },
    args,
    call: {
      type: "function_call" as const,
      name: "find_provider",
      call_id: "lookup",
      arguments: JSON.stringify(args),
    },
  };
}
vi.mock(import("@/lib/personal/research"), async (original) => ({
  ...(await original()),
  lookupProvider: vi.fn(),
}));
type Reply = {
  spaceId: string;
  senderId: string;
  parentMessageId?: string;
  content: { text: string };
};
const delivered: Reply[] = [];
vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = {
      async sendMessage({ body }: { body: Reply }) {
        delivered.push(body);
        return { id: randomUUID(), status: "dispatched" };
      },
    };
  },
}));

const pin = { personId: "owner", senderId: "agent", spaceId: "direct" };
const projectId = "project";
const secret = randomBytes(32);
const request =
  "Please book an appointment for me a physical therapist in Seattle.";
const question =
  "Which physical therapist or clinic in Seattle do you want me to book with?";
const followup = "Just find me one, please.";
const option = {
  name: "Example Physical Therapy",
  url: "https://example.org/locations/seattle",
};

beforeEach(() => {
  const { dataDir, photon } = config;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "provider-directory-"));
  config.dataDir = dir;
  config.photon = {
    mock: false,
    apiKey: "offline",
    projectId,
    spaceId: pin.spaceId,
    webhookSecret: "whsec_" + secret.toString("base64"),
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T21:00:00Z"));
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_READ_RECEIPTS", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("KUEBIKO_WEB_SEARCH", "1");
  vi.stubEnv("KUEBIKO_WEB_TASKS", "0");
  vi.stubEnv("TRACEROOT_ENABLED", "false");
  vi.stubEnv("OPENAI_API_KEY", "offline");
  const network = vi.fn().mockRejectedValue(Error("Unexpected network call"));
  vi.stubGlobal("fetch", network);
  vi.mocked(think).mockReset().mockResolvedValue(propose());
  vi.mocked(lookupProvider).mockResolvedValue(option);
  delivered.length = 0;
  update((db) => {
    db.photonSpace = pin;
  });
  return () => {
    const db = read();
    const startedBrowser = fs.existsSync(path.join(dir, "web-tasks"));
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.mocked(lookupProvider).mockReset();
    Object.assign(config, { dataDir, photon });
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
    expect(startedBrowser).toBe(false);
    expect(db.runs).toEqual([]);
    expect(db.approvals).toEqual([]);
  };
});

// A delivered clarification from before automatic directory lookup existed.
function priorQuestion(owner = pin.personId) {
  const id = randomUUID();
  const providerId = randomUUID();
  const sentAt = new Date(Date.now() - 2_000).toISOString();
  update(({ messages }) => {
    messages.push(
      {
        id,
        at: sentAt,
        channel: "photon",
        direction: "in",
        text: request,
        photonOrigin: { ...pin, projectId, sentAt, personId: owner },
      },
      {
        id: randomUUID(),
        channel: "photon",
        direction: "out",
        text: question,
        at: new Date(Date.now() - 1_000).toISOString(),
        mocked: false,
        providerId,
        replyTo: id,
      },
    );
  });
  return { original: id, question: providerId, plain: undefined };
}

function signedMessage(
  text: string,
  parentMessageId?: string,
  personId = pin.personId,
) {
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
        sentBy: { id: personId, kind: "human" },
        receivedBy: { id: pin.senderId, kind: "agent" },
        space: {
          id: pin.spaceId,
          kind: "direct",
          participantIds: [personId, pin.senderId],
        },
        content: { type: "text", format: "plain", text },
      },
    },
  });
  // Webhook retries may have distinct delivery IDs for the same iMessage.
  async function deliver() {
    const delivery = randomUUID();
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = createHmac("sha256", secret)
      .update([delivery, timestamp, raw].join("."))
      .digest("base64");
    const response = await POST(
      new Request("https://app.example.org/api/photon/webhook", {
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
  return { id, deliver };
}

async function expectOption(message: ReturnType<typeof signedMessage>) {
  await message.deliver();
  expect(delivered).toHaveLength(1);
  await message.deliver();
  expect(think).toHaveBeenCalledTimes(1);
  expect(lookupProvider).toHaveBeenCalledExactlyOnceWith(
    "physical therapy",
    "Seattle, WA",
  );
  expect(delivered).toHaveLength(1);
  expect(delivered[0]).toMatchObject({
    spaceId: pin.spaceId,
    senderId: pin.senderId,
    parentMessageId: message.id,
  });
  const { text } = delivered[0].content;
  expect(text).toContain(option.name);
  expect(text.match(/https?:\/\/\S+/g)).toEqual([option.url]);
  expect(text).not.toMatch(
    /\b(?:I(?:’ve|'ve| have)? (?:booked|scheduled|submitted)|your appointment is confirmed)\b/i,
  );
}

it("finds one option directly from the city without booking or asking for a clinic", async () => {
  await expectOption(signedMessage(request));
});

it.each(["plain", "question", "original"] as const)(
  "resumes a prior provider question with the correct thread target (%s)",
  async (kind) => {
    const targets = priorQuestion();
    await expectOption(signedMessage(followup, targets[kind]));
  },
);

it.each(["wrong parent", "prior owner", "unpaired sender"])(
  "does not consult the directory for a %s",
  async (kind) => {
    const targets = priorQuestion(
      kind === "prior owner" ? "other" : pin.personId,
    );
    const reply = signedMessage(
      followup,
      kind === "wrong parent" ? randomUUID() : targets.question,
      kind === "unpaired sender" ? "other" : pin.personId,
    );
    await reply.deliver();
    expect(lookupProvider).not.toHaveBeenCalled();
    expect(JSON.stringify(delivered)).not.toContain(option.url);
    if (kind === "unpaired sender") expect(delivered).toEqual([]);
  },
);

it("lets the model decline a lookup, even when the text would have matched the old parser", async () => {
  const text = "Do you have a part of town in mind?";
  vi.mocked(think).mockResolvedValueOnce({
    ...propose(),
    call: undefined,
    text,
    args: {},
  });
  await signedMessage(request).deliver();
  expect(delivered[0].content.text).toBe(text);
  expect(lookupProvider).not.toHaveBeenCalled();
});

it("lets the model use a service and place from separate signed turns without searching for the plan", async () => {
  const dialog = [
    ["Can you help arrange a visit?", "Do you have a provider in mind?"],
    [
      "Could you choose somewhere around Seattle?",
      "What kind of care would you like?",
    ],
    ["Maybe mental health counseling", "Does the format matter?"],
    ["Either is fine.", "Any particular coverage?"],
  ];
  for (const [text, reply] of dialog) {
    vi.mocked(think).mockResolvedValueOnce({
      ...propose(),
      call: undefined,
      text: reply,
      args: {},
    });
    await signedMessage(text).deliver();
    vi.advanceTimersByTime(1200);
  }
  expect(lookupProvider).not.toHaveBeenCalled();
  const decision = propose("mental health counseling");
  decision.args.coverage = "requested";
  vi.mocked(think).mockResolvedValueOnce(decision);
  vi.mocked(lookupProvider).mockResolvedValueOnce({
    ...option,
    name: "Cedar Harbor Counseling",
  });
  const response = signedMessage("My plan is Fictional Evergreen.");
  await response.deliver();
  await response.deliver();
  expect(think).toHaveBeenCalledTimes(5);
  expect(lookupProvider).toHaveBeenCalledExactlyOnceWith(
    "mental health counseling",
    "Seattle, WA",
  );
  expect(delivered.at(-1)?.content.text).toContain("Cedar Harbor Counseling");
  expect(delivered.at(-1)?.content.text).toContain(
    "haven’t verified your coverage",
  );
  expect(delivered.at(-1)?.content.text).not.toContain("Evergreen");
});

it.each([
  [
    "Don't search for physical therapy in Seattle.",
    "physical therapy",
    "Seattle",
  ],
  ["Find a practice in Seattle.", "mental health counseling", "Seattle"],
  ["Find a physical therapist near me.", "physical therapy", "Seattle"],
  [
    "Find a physical therapist in Seattle.",
    "physical therapy",
    "San Francisco",
  ],
  ["Find a physical therapist in Seattle, NY.", "physical therapy", "Seattle"],
  [
    "Find a physical therapist in Seattle.",
    "mental health counseling",
    "Seattle",
  ],
  [
    "Find a physical therapist in Seattle.",
    "physical therapy",
    "Seattle with insurance",
  ],
  [
    "Find a physical therapist in Seattle.",
    "physical therapy for Alex",
    "Seattle",
  ],
  [
    "Find a practice in Seattle. Here's https://example.org/physical-therapy",
    "physical therapy",
    "Seattle",
  ],
  [
    "Find a dentist. Here's https://example.org/Seattle",
    "dental care",
    "Seattle",
  ],
])(
  "rejects a tool proposal with unsupported fields or explicit refusal %#",
  async (text, service, city) => {
    vi.mocked(think).mockResolvedValueOnce(propose(service, city));
    await signedMessage(text).deliver();
    expect(lookupProvider).not.toHaveBeenCalled();
  },
);
it.each(["expired", "failed", "forgotten", "unconfirmed", "previous pairing"])(
  "doesn't borrow %s history",
  async (mode) => {
    priorQuestion();
    update(({ messages }) => {
      if (mode === "expired")
        messages[0].at = new Date(Date.now() - 600000).toISOString();
      if (mode === "failed") messages[1].failed = true;
      if (mode === "unconfirmed") delete messages[1].providerId;
      if (mode === "previous pairing")
        messages[0].photonOrigin!.spaceId = "old";
      if (mode === "forgotten")
        messages.push({
          id: randomUUID(),
          channel: "console",
          direction: "in",
          text: "Please forget that.",
          at: new Date().toISOString(),
        });
    });
    await signedMessage(followup).deliver();
    expect(lookupProvider).not.toHaveBeenCalled();
  },
);
