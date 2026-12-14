import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { POST as photon } from "@/app/api/photon/webhook/route";
import { POST as web } from "@/app/api/chat/route";
import { GET as state } from "@/app/api/state/route";
import { GET as calendar } from "@/app/api/calendar/route";
import { config } from "@/lib/config";
import { read, update, type DB } from "@/lib/store";
import { reservationSlot } from "@/lib/personal/confirmed";

// Real routes, signed messages, private ledger, API validation, and .ics
// download. The only transports are these synthetic provider responses.
vi.mock("@photon-ai/api", () => ({
  Photon: class {
    projects = {
      sendMessage: async () => ({ id: randomUUID(), status: "dispatched" }),
    };
  },
}));

const secret = randomBytes(32);
const phone = { spaceId: "space", personId: "human", senderId: "line" };
const attendee = {
  name: "Tester",
  email: "tester@example.org",
  timeZone: "America/Los_Angeles",
};
const host = { id: 7, username: "test-coach" };
const provider = {
  alias: "Coach",
  username: host.username,
  slug: "intro",
  eventTypeId: 42,
  free: true,
  attendeeName: attendee.name,
  attendeeEmail: attendee.email,
};
const start = "2026-12-14T18:00:00.000Z";
const end = "2026-12-14T18:30:00.000Z";
const privateId = "private-provider-id";
const sent: { to: string; subject: string; body_text: string }[] = [];
const visits: string[] = [];

beforeEach(() => {
  const original = {
    dataDir: config.dataDir,
    appUrl: config.appUrl,
    primitive: config.primitive,
    photon: config.photon,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "booking-flow-"));
  config.dataDir = dir;
  config.appUrl = "https://chat.example.org";
  config.photon = {
    mock: false,
    apiKey: "fixture",
    projectId: "project",
    spaceId: phone.spaceId,
    webhookSecret: "whsec_" + secret.toString("base64"),
  };
  config.primitive = {
    mock: false,
    apiKey: "fixture",
    from: "sender@synthetic.primitive.email",
    webhookSecret: "fixture",
    notifyTo: "",
  };
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-13T19:00:00Z"));
  vi.stubEnv("APP_TOKEN", "app-secret");
  vi.stubEnv("PHOTON_SENDER_ID", phone.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_READ_RECEIPTS", "0");
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("KUEBIKO_DIRECT_EMAIL", "1");
  vi.stubEnv("KUEBIKO_CONTACTS", JSON.stringify({ Sam: "sam@example.org" }));
  vi.stubEnv(
    "KUEBIKO_SCHEDULES",
    JSON.stringify({ Coach: host.username + "/intro" }),
  );
  vi.stubEnv("KUEBIKO_CAL_EVENT", JSON.stringify(provider));
  vi.stubEnv("OPENAI_API_KEY", "offline");
  vi.stubEnv("TRACEROOT_ENABLED", "false");
  sent.length = 0;
  visits.length = 0;
  update((db) => {
    db.photonSpace = phone;
  });
  const unexpected = vi.fn();
  vi.stubGlobal("fetch", async (input: string | URL, init: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "api.cal.com") {
      const success = (data: unknown) =>
        Response.json({ status: "success", data });
      if (url.pathname === "/v2/slots")
        return success({ "2026-12-14": [start] });
      if (url.pathname === "/v2/event-types")
        return success([
          {
            id: 42,
            slug: "intro",
            ownerId: host.id,
            users: [host],
            hidden: false,
            recurrence: null,
            bookingRequiresAuthentication: false,
            isInstantEvent: false,
            bookingUrl: "https://cal.com/test-coach/intro",
            lengthInMinutes: 30,
            locations: [{ type: "integration", integration: "cal-video" }],
            price: 0,
            currency: "usd",
            metadata: {},
            bookingFields: [],
          },
        ]);
      if (url.pathname === "/v2/bookings" && init.method === "POST") {
        visits.push(JSON.parse(String(init.body)).start);
        return success({
          uid: privateId,
          status: "accepted",
          attendees: [attendee],
          hosts: [host],
          eventType: { id: 42, slug: "intro" },
          start,
          end,
          duration: 30,
          location: "https://app.cal.com/video/" + privateId,
        });
      }
    }
    if (
      url.href === "https://api.primitive.dev/v1/send-mail" &&
      init.method === "POST"
    ) {
      sent.push(JSON.parse(String(init.body)));
      return Response.json({
        success: true,
        data: { id: randomUUID(), delivery_status: "delivered" },
      });
    }
    unexpected(url.hostname);
    throw Error("Unexpected provider request");
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, original);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(unexpected).not.toHaveBeenCalled();
  };
});

async function message(
  text: string,
  parentMessageId?: string,
  id = randomUUID(),
) {
  vi.setSystemTime(Date.now() + 1000);
  const body = JSON.stringify({
    type: "message.received",
    data: {
      projectId: "project",
      object: {
        id,
        parentMessageId,
        platform: "imessage",
        createdAt: new Date().toISOString(),
        space: {
          id: phone.spaceId,
          kind: "direct",
          participantIds: [phone.personId, phone.senderId],
        },
        receivedBy: { id: phone.senderId },
        sentBy: { id: phone.personId, kind: "human" },
        content: { type: "text", format: "plain", text },
      },
    },
  });
  const delivery = randomUUID(),
    ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", secret)
    .update([delivery, ts, body].join("."))
    .digest("base64");
  const result = await photon(
    new Request("https://chat.example.org/api/photon/webhook", {
      method: "POST",
      body,
      headers: {
        "webhook-id": delivery,
        "webhook-timestamp": ts,
        "webhook-signature": "v1," + sig,
      },
    }),
  );
  expect(result.status).toBe(200);
  return read().messages.find((m) => m.id === "reply-" + delivery)?.text ?? "";
}

async function chat(text: string, webMailId?: string) {
  const response = await web(
    new Request("https://chat.example.org/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text, webMailId }),
    }),
  );
  return (await response.json()).reply as string;
}
async function displayedMailId() {
  const { messages } = await (await state()).json();
  const id = messages.findLast(
    (m: { channel: string }) => m.channel === "console",
  )?.id;
  expect(id).toMatch(/^[a-f0-9]{24}$/);
  return id as string;
}
const latest = () => read().messages.at(-1)?.providerId;
const download = (url: string, cookie = "app_token=app-secret") =>
  calendar(new Request(url, { headers: { cookie } }));
function manual() {
  fs.writeFileSync(
    path.join(config.dataDir, "cal-confirmation.json"),
    JSON.stringify({
      uid: privateId,
      status: "accepted",
      start,
      length: 30,
      price: 0,
    }),
  );
}

const draftRequest =
  "Draft an email to my test inbox saying Please confirm the visit.";

it("binds send and discard to the exact displayed web preview, including after replacement", async () => {
  const first = await chat(draftRequest);
  expect(first).toContain("Type “send email”");
  expect(first).toContain("“discard email”");
  expect(first).toContain("five minutes");
  const oldId = await displayedMailId();
  expect(await chat("discard email", oldId)).toContain("discarded");
  const replacement = await chat(draftRequest);
  expect(replacement).not.toBe(first);
  expect(await displayedMailId()).not.toBe(oldId);
  expect(await chat("send email", oldId)).toContain("Nothing sent");
  expect(await chat("email status")).toContain(replacement);
  expect(await chat("discard email", oldId)).toContain("Nothing sent");
  expect(await chat("email status")).toContain(replacement);
  expect(await chat("send email")).toContain("Nothing sent");
  expect(await chat("email status")).toContain(replacement);
  const freshId = await displayedMailId();
  expect(sent).toEqual([]);
  expect(await chat("send email", freshId)).toContain("confirmed delivery");
  expect(await chat("send email", freshId)).toContain("Nothing sent");
  expect(sent).toHaveLength(1);
  expect(sent[0].to).toBe(config.primitive.from);
  expect(replacement).toContain(sent[0].subject);
  expect(replacement).toContain(sent[0].body_text);
});

it("does not send on yes, an altered draft, or expiry even after reviewing email status", async () => {
  await chat(draftRequest);
  const id = await displayedMailId();
  expect(await chat("yes", id)).not.toContain("confirmed delivery");
  expect(await chat("send email", id)).toContain("Nothing sent");
  await chat("email status");
  const review = await displayedMailId();
  const { changeMailbox } = await import("@/lib/mailbox/state");
  changeMailbox((box) => {
    box.draft!.body = "Replacement";
  });
  expect(await chat("send email", review)).toContain("Nothing sent");
  vi.setSystemTime(Date.now() + 299_000);
  expect(await chat("email status")).toContain("Replacement");
  const refreshed = await displayedMailId();
  vi.setSystemTime(Date.now() + 1000);
  expect(await chat("send email", refreshed)).toContain("Nothing sent");
  expect(sent).toEqual([]);
});

it("books, reads back, sends an approved copy, exports and explains how to make changes", async () => {
  expect(await message("Book with Coach")).toContain("Which time works");
  expect(await message("the first one")).toContain("Should I book");
  expect(visits).toEqual([]);
  expect(await message("yes")).toContain("confirmed your booking");
  expect(visits).toEqual([start]);
  expect(await message("My appointments")).toContain("Coach");
  const preview = await message("Email my booking confirmation");
  expect(preview).toContain("To: " + attendee.email);
  expect(preview).toContain("Mon, Dec 14, 2026, 10:00 AM PST");
  expect(preview).toContain("Should I send this email?");
  expect(preview).not.toContain(privateId);
  expect(sent).toEqual([]);
  const parent = latest(),
    approval = randomUUID();
  expect(await message("yes", parent, approval)).toContain(
    "confirmed delivery",
  );
  expect(await message("yes", parent, approval)).toBe("");
  expect(sent).toHaveLength(1);
  expect(sent[0].to).toBe(attendee.email);
  expect(preview).toContain(sent[0].body_text);
  const exported = await message("Add my appointment to my calendar");
  expect(exported).toContain("save or import");
  const url = exported.split("\n").at(-1)!;
  expect(download(url, "").status).toBe(401);
  const ics = await download(url).text();
  expect(ics).toContain("DTSTART:20261214T180000Z");
  expect(ics).toContain("DTEND:20261214T183000Z");
  expect(ics).toContain("SUMMARY:Cal.com appointment");
  expect(ics + url).not.toMatch(
    /private-provider-id|tester@|ATTENDEE|Bright Steps|app-secret/,
  );
  expect(await message("Cancel reservation")).toContain("Cal.com confirmation");
  expect(await message("Please reschedule my appointment")).toContain(
    "contact the provider",
  );
  expect(await message("My bookings")).toContain("Coach");
  expect(visits).toHaveLength(1);
});

it("offers a web calendar download but keeps real confirmation email on the paired phone", async () => {
  manual();
  expect(await chat("Email my booking confirmation")).toContain("paired phone");
  const url = (await chat("Export my appointment")).split("\n").at(-1)!;
  expect(download(url).status).toBe(200);
  fs.unlinkSync(path.join(config.dataDir, "cal-confirmation.json"));
  expect(download(url).status).toBe(404);
  expect(sent).toHaveLength(0);
});

it.each(["receipt", "address", "expiry"])(
  "rechecks the booking before sending after a change to %s",
  async (change) => {
    manual();
    expect(await message("Email my Cal.com booking confirmation")).toContain(
      "Should I send",
    );
    if (change === "receipt")
      fs.unlinkSync(path.join(config.dataDir, "cal-confirmation.json"));
    if (change === "address")
      vi.stubEnv(
        "KUEBIKO_CAL_EVENT",
        JSON.stringify({ ...provider, attendeeEmail: "other@example.org" }),
      );
    if (change === "expiry") vi.setSystemTime(Date.now() + 300_000);
    expect(await message("yes")).not.toContain("confirmed delivery");
    expect(sent).toHaveLength(0);
  },
);

it("asks which time when more than one saved appointment exists and exports the selected receipt", async () => {
  manual();
  const another = Date.parse(start) + 86_400_000;
  update((db: DB) =>
    Object.assign(db, {
      calReservations: {
        claims: [
          {
            uid: "other-uid",
            slot: reservationSlot(42, another),
            start: another,
          },
        ],
      },
    }),
  );
  expect(await message("Export my appointment")).toContain(
    "Which Cal.com booking",
  );
  const url = (await message("2")).split("\n").at(-1)!;
  const file = await download(url).text();
  expect(file).toContain("DTSTART:20261215T180000Z");
  expect(file).not.toContain("DTEND");
  expect(await message("Email my booking confirmation")).toContain(
    "Which Cal.com booking",
  );
  expect(await message("1")).toContain("Mon, Dec 14");
  expect(await message("yes")).toContain("confirmed delivery");
  expect(sent).toHaveLength(1);
});

it.each([
  "Email Sam saying I am running late.",
  "Email Sam: I am running late.",
  "Send email to Sam saying I am running late.",
  "Email sam@example.org saying I am running late.",
  "Email sam@example.org: I am running late.",
  "Send email to sam@example.org saying I am running late.",
])("previews and discards without sending for %s", async (text) => {
  const reply = await message(text);
  expect(reply).toContain("sam@example.org");
  expect(reply).toContain("I am running late.");
  expect(reply).toContain("Should I send");
  expect(await message("no")).toContain("discarded");
  expect(sent).toEqual([]);
});

it("does not substitute a new attendee for the original one when emailing a receipt", async () => {
  await message("Book with Coach");
  await message("the first one");
  expect(await message("yes")).toContain("confirmed your booking");
  vi.stubEnv(
    "KUEBIKO_CAL_EVENT",
    JSON.stringify({ ...provider, attendeeEmail: "other@example.org" }),
  );
  expect(await message("Email my appointment confirmation")).toContain(
    "can’t verify the attendee",
  );
  expect(sent).toHaveLength(0);
});

it("withdraws the pending request on a natural cancellation without claiming to cancel a booking", async () => {
  await message("Book with Coach");
  expect(await message("the first one")).toContain("Should I book");
  expect(await message("Please cancel my appointment")).toContain(
    "Existing bookings are unchanged.",
  );
  expect(visits).toHaveLength(0);
});

it("labels test inbox results and points to the distinct private contact inbox", async () => {
  const list = await message("Check my inbox");
  expect(list).toContain("test inbox");
  expect(list).toContain("contact inbox");
  expect(await message("Check my contact inbox")).toContain(
    "No matching messages",
  );
  expect(await chat("Check my contact inbox")).toContain("paired phone");
});

it.each([
  "expired",
  "changed recipient",
  "wrong parent",
  "intervening message",
])(
  "requires a fresh signed reply to the exact direct-email preview (%s)",
  async (change) => {
    const review = await message("Email sam@example.org: I am late.");
    expect(review).toContain("Should I send");
    const parent = latest();
    if (change === "expired") vi.setSystemTime(Date.now() + 300000);
    if (change === "changed recipient")
      update((db) => {
        db.messages.at(-1)!.text = review.replace(
          "sam@example.org",
          "other@example.org",
        );
      });
    if (change === "intervening message") await message("help");
    await message("yes", change === "wrong parent" ? randomUUID() : parent);
    expect(sent).toHaveLength(0);
  },
);
