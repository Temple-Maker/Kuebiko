import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SendMessageRequest } from "@photon-ai/api";
import { PDFCheckBox, PDFDocument, PDFTextField } from "pdf-lib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "@/app/api/photon/webhook/route";
import { demoIntakeFields } from "@/lib/artifacts/intake-demo";
import { config } from "@/lib/config";
import { read, update } from "@/lib/store";
import { think } from "@/lib/autonomy/model";
import { extractDocument } from "@/lib/personal/documents";

// Keep the supplied blank outside the repository. Set KUEBIKO_INTAKE_PDF
// when running this suite from a different machine or download location.
const fixture =
  process.env.KUEBIKO_INTAKE_PDF ||
  path.join(os.homedir(), "Downloads", "Ongoing_Intake_Contact_9-25-2.pdf");
const projectId = "offline";
const pin = { personId: "parent", senderId: "agent", spaceId: "paired" };
const secret = randomBytes(32);
const mime = "application/pdf";
const details =
  "Applicant: Maya Bell; County: San Francisco; Parent: Alex Bell; Language: English";
const uploadAttachment = vi.fn(async ({ body }: { body: File }) => ({
  id: randomUUID(),
  projectId,
  filename: body.name,
  sizeBytes: body.size,
  contentType: body.type,
}));
const sendMessage = vi.fn(async ({ body }: { body: SendMessageRequest }) => {
  const origin = { projectId, platform: "imessage" };
  return {
    ...origin,
    id: randomUUID(),
    status: "dispatched",
    deletedAt: null,
    parentMessageId: body.parentMessageId,
    content: body.content,
    sentBy: { ...origin, id: pin.senderId, kind: "agent" },
    space: {
      ...origin,
      id: pin.spaceId,
      kind: "direct",
      participantIds: [pin.personId, pin.senderId],
    },
  };
});
vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = { sendMessage, uploadAttachment };
  },
}));
vi.mock("@/lib/autonomy/model", async (original) => ({
  ...(await original<typeof import("@/lib/autonomy/model")>()),
  think: vi.fn().mockRejectedValue(Error("Unexpected model call")),
  metric: vi.fn(),
}));
vi.mock("@/lib/personal/documents", async (original) => ({
  ...(await original<typeof import("@/lib/personal/documents")>()),
  extractDocument: vi
    .fn()
    .mockRejectedValue(Error("Unexpected document extraction")),
}));

// Replaying the same Photon message with a fresh webhook ID exercises the
// application's inbound claim independently of the transport signature.
async function receive(
  input?: string | { caption: string },
  parent?: string,
  id: string = randomUUID(),
  tamper = false,
) {
  const createdAt = new Date().toISOString();
  const file = { type: "attachment", attachmentId: "blank" };
  const plain = (text: string) => ({ type: "text", format: "plain", text });
  const content =
    input === undefined
      ? file
      : typeof input === "string"
        ? plain(input)
        : { type: "group", parts: [file, plain(input.caption)] };
  const raw = JSON.stringify({
    type: "message.received",
    data: {
      projectId,
      object: {
        id,
        projectId,
        platform: "imessage",
        status: "received",
        createdAt,
        timestamps: { receivedAt: createdAt },
        parentMessageId: parent,
        sentBy: { id: pin.personId, kind: "human", projectId },
        receivedBy: { id: pin.senderId, kind: "agent", projectId },
        space: {
          id: pin.spaceId,
          kind: "direct",
          participantIds: [pin.personId, pin.senderId],
          projectId,
        },
        content,
      },
    },
  });
  const event = randomUUID();
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac("sha256", secret)
    .update([event, timestamp, raw].join("."))
    .digest("base64");
  const response = await POST(
    new Request("https://app.invalid/api/photon/webhook", {
      method: "POST",
      body: tamper ? raw + " " : raw,
      headers: {
        "webhook-id": event,
        "webhook-timestamp": timestamp,
        "webhook-signature": "v1," + signature,
      },
    }),
  );
  expect(response.status).toBe(tamper ? 401 : 200);
  vi.setSystemTime(Date.now() + 1000);
  return id;
}

async function prompt() {
  const original = await receive();
  expect(uploadAttachment).not.toHaveBeenCalled();
  expect(sendMessage).toHaveBeenCalledTimes(1);
  const content = sendMessage.mock.calls[0][0].body.content;
  if (content.type !== "text") throw Error("Expected a private intake prompt");
  expect(content.text).toMatch(/intake form/i);
  expect(content.text).toContain("Applicant:");
  const row = read().messages.find(
    (m) => m.direction === "out" && m.replyTo === original,
  );
  expect(row).toMatchObject({
    privateKind: "media",
    providerId: expect.any(String),
  });
  return { original, promptId: row!.providerId! };
}

function privateLedger() {
  const db = read();
  for (const m of db.messages)
    expect(["media", "artifact"]).toContain(m.privateKind);
  const stored = JSON.stringify(db);
  expect(stored).not.toMatch(
    /Maya|Alex Bell|Marin|Spanish|San Francisco|English|Applicant:|%PDF-|JVBERi0/,
  );
  for (const [id, value] of Object.entries(demoIntakeFields())) {
    if (value.length >= 8)
      expect(stored.includes(value), "Private field " + id).toBe(false);
  }
}

type Copy = "details" | "names" | "demo" | "edited";
async function checkPdf(answerId: string, kind: Copy = "details") {
  const version = kind === "edited" ? 2 : 1;
  expect(uploadAttachment).toHaveBeenCalledTimes(version);
  const file = uploadAttachment.mock.calls[version - 1][0].body;
  const upload = await uploadAttachment.mock.results[version - 1].value;
  expect(file.name).toBe("intake.pdf");
  expect(file.type).toBe(mime);
  const attachments = sendMessage.mock.calls
    .map(([{ body }]) => body)
    .filter((body) => body.content.type === "attachment");
  expect(attachments).toHaveLength(version);
  expect(attachments.at(-1)).toEqual({
    senderId: pin.senderId,
    spaceId: pin.spaceId,
    content: { type: "attachment", attachmentId: upload.id },
  });
  const filled = await PDFDocument.load(await file.arrayBuffer());
  const blank = await PDFDocument.load(fs.readFileSync(fixture));
  expect(filled.getPageCount()).toBe(3);
  const form = filled.getForm();
  expect(form.getFields()).toHaveLength(68);
  const demo = kind === "demo" || kind === "edited";
  const names = { "4": "Maya", "6": "Bell", "22": "Alex Bell" };
  const expected: Record<string, string> = demo
    ? { ...demoIntakeFields() }
    : { ...names };
  if (demo)
    expect(expected).toMatchObject({ ...names, "2": "On", "19": "Spanish" });
  if (kind === "details" || kind === "edited") {
    delete expected["2"];
    expected["1"] = "On";
    expected["19"] = "English";
  }
  let populated = 0;
  const office = ["32", "33", "34", "35"];
  for (const field of blank.getForm().getFields()) {
    const key = field.getName();
    const copy = form.getField(key);
    expect(copy.isReadOnly(), key).toBe(field.isReadOnly());
    if (field instanceof PDFTextField) {
      const value = form.getTextField(key).getText();
      if (office.includes(key)) {
        expect(value, key).toBe(field.getText());
        expect(expected[key], key).toBeUndefined();
      } else {
        expect(value, key).toBe(expected[key] ?? field.getText());
        if (value?.trim()) populated++;
      }
    } else if (field instanceof PDFCheckBox) {
      expect(form.getCheckBox(key).isChecked(), key).toBe(
        expected[key] === "On",
      );
    } else throw Error("Unexpected widget " + key);
  }
  if (demo) {
    expect(populated).toBe(36);
    // These groups are independent checkbox widgets in the PDF itself.
    for (const group of [
      [1, 2, 3],
      [36, 37, 38, 39, 40],
      [50, 51],
      [53, 54, 55],
      [56, 57],
      [58, 59],
      [62, 63],
      [65, 66],
    ]) {
      const marked = group.filter((id) =>
        form.getCheckBox(String(id)).isChecked(),
      );
      expect(
        marked.length,
        "Conflicting choices " + group.join("/"),
      ).toBeLessThanOrEqual(1);
    }
  }
  const artifacts = read().messages.filter((m) => m.privateKind === "artifact");
  expect(artifacts).toHaveLength(version);
  expect(artifacts.at(-1)).toMatchObject({
    channel: "photon",
    direction: "out",
    replyTo: answerId,
    mocked: false,
    providerId: expect.any(String),
  });
  privateLedger();
}

function acknowledgement(answerId: string) {
  const row = read().messages.find(
    (m) =>
      m.privateKind === "media" &&
      m.direction === "out" &&
      m.replyTo === answerId,
  );
  expect(row?.providerId).toEqual(expect.any(String));
  return row!.providerId!;
}

describe.skipIf(!fs.existsSync(fixture))(
  "signed GGRC intake on the paired phone",
  () => {
    beforeEach(() => {
      const saved = { dataDir: config.dataDir, photon: config.photon };
      const dir = fs.mkdtempSync(
        path.join(os.tmpdir(), "kuebiko-intake-phone-"),
      );
      const bytes = fs.readFileSync(fixture);
      const url =
        "https://api.photon.codes/v1/projects/" +
        projectId +
        "/attachments/blank";
      const network = vi.fn(async (input: unknown) => {
        if (input === url)
          return Response.json({
            id: "blank",
            projectId,
            filename: path.basename(fixture),
            sizeBytes: bytes.length,
            contentType: mime,
          });
        if (input === url + "/content")
          return new Response(new Uint8Array(bytes));
        throw Error("Unexpected network request");
      });
      vi.clearAllMocks();
      vi.stubGlobal("fetch", network);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("2026-12-13T22:00:00Z"));
      vi.stubEnv("DATA_DIR", dir);
      vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
      vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
      vi.stubEnv("KUEBIKO_READ_RECEIPTS", "0");
      vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
      vi.stubEnv("KUEBIKO_MEDIA", "1");
      vi.stubEnv("KUEBIKO_ARTIFACTS", "1");
      vi.stubEnv("FAMILY_OFFLINE", "0");
      vi.stubEnv("OPENAI_API_KEY", "");
      config.dataDir = dir;
      config.photon = {
        projectId,
        mock: false,
        spaceId: pin.spaceId,
        apiKey: "synthetic",
        webhookSecret: "whsec_" + secret.toString("base64"),
      };
      update((db) => {
        db.photonSpace = { ...pin };
      });
      return () => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.unstubAllEnvs();
        Object.assign(config, saved);
        fs.rmSync(dir, { recursive: true, force: true });
        expect(think).not.toHaveBeenCalled();
        expect(extractDocument).not.toHaveBeenCalled();
        for (const [input] of network.mock.calls)
          expect([url, url + "/content"]).toContain(input);
      };
    });

    it("fills the original privately once despite duplicate deliveries", async () => {
      const { original } = await prompt();
      await receive(undefined, undefined, original);
      expect(sendMessage).toHaveBeenCalledTimes(1);
      const id = await receive(details, original);
      const count = sendMessage.mock.calls.length;
      await receive(details, original, id);
      expect(sendMessage).toHaveBeenCalledTimes(count);
      await checkPdf(id);
    });

    it("fills all 36 personal text fields and the demo selections on explicit request", async () => {
      const { promptId } = await prompt();
      const answer = await receive("Use demo family", promptId);
      await checkPdf(answer, "demo");
    });

    it("returns the full sample for a plain demo request and explains the remaining blanks", async () => {
      await prompt();
      const answer = await receive("Can you fill it out with the demo family?");
      await checkPdf(answer, "demo");
      await receive("What’s missing?", acknowledgement(answer));
      expect(sendMessage.mock.calls.at(-1)![0].body.content).toMatchObject({
        type: "text",
        text: expect.stringMatching(/36 text fields.*GGRC office/i),
      });
      expect(uploadAttachment).toHaveBeenCalledTimes(1);
      privateLedger();
    });

    it("keeps personal edits and the sample separate", async () => {
      const { promptId } = await prompt();
      const id = await receive(details, promptId);
      await receive("Use demo family", acknowledgement(id));
      await checkPdf(id);
      expect(sendMessage.mock.calls.at(-1)![0].body.content).toMatchObject({
        text: expect.stringMatching(/fresh blank/i),
      });
    });

    it("accepts a blank and explicit demo caption together in a signed group", async () => {
      const answer = await receive({ caption: "Use demo family" });
      await checkPdf(answer, "demo");
    });

    it("answers missing-field questions privately on the prompt and returned PDF without extra copies", async () => {
      const { promptId } = await prompt();
      const answer = await receive(
        "Applicant: Maya Bell; Parent: Alex Bell",
        promptId,
      );
      await checkPdf(answer, "names");
      const pdfId = read().messages.find(
        (m) => m.privateKind === "artifact",
      )!.providerId!;
      for (const [parent, question] of [
        [promptId, "What else do you need?"],
        [pdfId, "What’s missing?"],
      ]) {
        const before = sendMessage.mock.calls.length;
        const request = await receive(question, parent);
        expect(sendMessage).toHaveBeenCalledTimes(before + 1);
        const last = sendMessage.mock.calls.at(-1)![0].body.content;
        if (last.type !== "text")
          throw Error("Expected a private missing-field answer");
        expect(last.text, question).toMatch(/\bcounty\b/i);
        expect(last.text, question).toMatch(/\blanguage\b/i);
        // A generic editing example also contains both field labels.
        expect(last.text, question).not.toMatch(
          /\b(?:Maya|Alex|Bell|San Francisco|English)\b/i,
        );
        expect(read().messages.at(-1)).toMatchObject({
          direction: "out",
          privateKind: "media",
          replyTo: request,
        });
        expect(uploadAttachment).toHaveBeenCalledTimes(1);
        privateLedger();
      }
    });

    it("changes only county and language when editing the full demo through its acknowledgement", async () => {
      const { promptId } = await prompt();
      const first = await receive("Use demo family", promptId);
      await checkPdf(first, "demo");
      const edit = "County: San Francisco; Language: English";
      const parent = acknowledgement(first);
      const second = await receive(edit, parent);
      await receive(edit, parent, second);
      await checkPdf(second, "edited");
    });

    it("expires the draft from upload time even through a newer acknowledgement", async () => {
      const { promptId } = await prompt();
      vi.setSystemTime(Date.now() + 9 * 60_000);
      const first = await receive("Use demo family", promptId);
      await checkPdf(first, "demo");
      vi.setSystemTime(Date.now() + 61_000);
      await receive(
        "County: San Francisco; Language: English",
        acknowledgement(first),
      );
      await checkPdf(first, "demo");
      const last = sendMessage.mock.calls.at(-1)![0].body.content;
      expect(last).toMatchObject({
        type: "text",
        text: expect.stringMatching(/again|expired/i),
      });
    });

    it("accepts an immediate unthreaded reply with unambiguous form labels", async () => {
      await prompt();
      const answer = await receive(details);
      await checkPdf(answer);
    });

    it("rejects tampered requests and unrelated parents", async () => {
      await receive(undefined, undefined, randomUUID(), true);
      expect(fetch).not.toHaveBeenCalled();
      expect(sendMessage).not.toHaveBeenCalled();
      const { original } = await prompt();
      await receive(details, original, randomUUID(), true);
      await receive(details, randomUUID());
      expect(uploadAttachment).not.toHaveBeenCalled();
      expect(
        sendMessage.mock.calls.some(
          ([{ body }]) => body.content.type === "attachment",
        ),
      ).toBe(false);
      privateLedger();
    });
  },
);
