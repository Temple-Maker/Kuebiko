import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { config } from "@/lib/config";
import { lookupPhysicalTherapy } from "@/lib/personal/research";
import { read, update } from "@/lib/store";

// Keep the signed inbound route and the real directory decision intact.
// Only the public lookup and outbound iMessage transport return fixtures.
vi.mock(import("@/lib/personal/research"), async (original) => ({
  ...(await original()),
  lookupPhysicalTherapy: vi.fn(),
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
  vi.mocked(lookupPhysicalTherapy).mockResolvedValue(option);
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
    vi.mocked(lookupPhysicalTherapy).mockReset();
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
  return providerId;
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
  expect(lookupPhysicalTherapy).toHaveBeenCalledExactlyOnceWith("Seattle");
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

it.each(["plain", "threaded"])(
  "resumes a prior provider question from a %s signed reply",
  async (kind) => {
    const parent = priorQuestion();
    await expectOption(
      signedMessage(followup, kind === "threaded" ? parent : undefined),
    );
  },
);

it.each(["wrong parent", "prior owner", "unpaired sender"])(
  "does not consult the directory for a %s",
  async (kind) => {
    const parent = priorQuestion(kind === "prior owner" ? "other" : pin.personId);
    const reply = signedMessage(
      followup,
      kind === "wrong parent" ? randomUUID() : parent,
      kind === "unpaired sender" ? "other" : pin.personId,
    );
    await reply.deliver();
    expect(lookupPhysicalTherapy).not.toHaveBeenCalled();
    expect(JSON.stringify(delivered)).not.toContain(option.url);
    if (kind === "unpaired sender") expect(delivered).toEqual([]);
  },
);
