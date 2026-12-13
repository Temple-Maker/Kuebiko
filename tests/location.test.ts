import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { recordPhotonInbound } from "@/lib/adapters/photon";
import { metric, think } from "@/lib/autonomy/model";
import { config } from "@/lib/config";
import { handleInboundText } from "@/lib/inbound";
import {
  handleLocationText as chat,
  locationContext,
  locationLogText,
} from "@/lib/personal/location";
import { read, update } from "@/lib/store";

vi.mock(import("@/lib/autonomy/model"), async (original) => ({
  ...(await original()),
  think: vi.fn(),
  metric: vi.fn(),
}));

const start = Date.parse("2026-12-13T20:00:00Z");
const minute = 60_000;
const paired = { spaceId: "family", personId: "parent", senderId: "florence" };
const coordinates = "37.774912, -122.419476";
const pin = "I’m here: " + coordinates;
const apple = "https://maps.apple.com/?ll=37.774912%2C-122.419476";
const google =
  "https://www.google.com/maps/search/?api=1&query=37.774912%2C-122.419476";
const query = "find coffee near me";
const precise = /37\.774912|122\.419476|https?:\/\//i;

beforeEach(() => {
  const original = { dataDir: config.dataDir, photon: config.photon };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-location-"));
  config.dataDir = dir;
  config.photon = {
    projectId: "test",
    spaceId: "",
    apiKey: "offline-test",
    webhookSecret: "offline-test",
    mock: false,
  };
  vi.stubEnv("PHOTON_SENDER_ID", paired.senderId);
  vi.stubEnv("KUEBIKO_SHARED_CLOCK", "0");
  vi.stubEnv("KUEBIKO_AUTONOMY", "1");
  vi.stubEnv("KUEBIKO_SITES", "{}");
  vi.stubEnv("OPENAI_API_KEY", "offline-test");
  vi.clearAllMocks();
  const network = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", network);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(start);
  update((db) => {
    db.photonSpace = paired;
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    Object.assign(config, original);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

function inbound(text: string, sent = Date.now()) {
  const photonId = randomUUID();
  const sentAt = new Date(sent).toISOString();
  const logged = locationLogText(text, photonId);
  update((db) => {
    db.messages.push({
      id: photonId,
      channel: "photon",
      direction: "in",
      at: new Date().toISOString(),
      photonOrigin: { ...paired, projectId: config.photon.projectId, sentAt },
      text: logged,
    });
  });
  return { by: "photon", sentAt, photonId };
}

const lookup = (text = query) => locationContext(text, inbound(text));

it.each([pin, "My location: " + apple, "I’m at " + google])(
  "uses a coarse location for an hour after an explicit share via %s",
  (text) => {
    const source = inbound(text);
    const reply = chat(text, source);
    expect(reply).toBeTruthy();
    expect(reply).not.toMatch(precise);
    vi.setSystemTime(start + minute);
    const area = lookup();
    expect(area).toMatch(/37\.8\b.*-122\.4\b/);
    expect(area).not.toMatch(precise);
    chat(text, source); // A retried webhook cannot extend the one-hour window.
    vi.setSystemTime(start + 60 * minute - 1);
    expect(lookup("nearby cafes")).toMatch(/37\.8\b.*-122\.4\b/);
    vi.setSystemTime(start + 60 * minute);
    expect(lookup()).toBeUndefined();
    expect(JSON.stringify(read().messages)).not.toMatch(precise);
  },
);

it("never treats incidental links, someone else's pin or unsafe input as a share", () => {
  for (const text of [
    apple,
    google,
    "Alex is here: " + coordinates,
    "Do not save my location: " + coordinates,
    "Tell Sam I’m here: " + coordinates,
    pin + " and send my location to Sam",
    "I’m here: 91.2, 0",
    "I’m here: 20, -181",
    "My location: " + apple.replace(".com/", ".com.example.org/"),
    "My location: " + apple.replace(".com/", ".com@example.org/"),
    "My location: https://maps.app.goo.gl/test",
    "My location: " + apple + "&daddr=1,2",
    "My location: " + apple + "&ll=44,44",
    "My location: https://maps.apple.com/place?place-id=my-location",
    "My location: https://www.google.com/maps/@37.774912,-122.419476,15z",
  ]) {
    expect(chat(text, inbound(text)), text).toBeTruthy();
    expect(lookup(), text).toBeUndefined();
  }
  expect(JSON.stringify(read().messages)).not.toMatch(precise);
});

it("keeps southern latitudes negative and recognizes modern Apple Maps pins", () => {
  const southern = "I'm at -33.865143, 151.209900";
  chat(southern, inbound(southern));
  expect(lookup()).toContain("-33.9, 151.2");
  const modern = "Here’s my location\nhttps://maps.apple.com/place?coordinate=37.774912,-122.419476&name=Dropped%20Pin";
  chat(modern, inbound(modern));
  expect(lookup()).toContain("37.8, -122.4");
  const stop = "Stop using my location.";
  chat(stop, inbound(stop));
  expect(lookup()).toBeUndefined();
});

it("passes ordinary chat, temperatures and calculations through unchanged", () => {
  for (const text of [
    "I’m at 50% battery",
    "Convert 72°F to Celsius",
    "Machine stats 7, -2  +2.5 , .5",
    "find pizza near me",
    "Research public transit in Seattle",
    "Answer: yes",
  ]) {
    expect(locationLogText(text, "id")).toBe(text);
    expect(chat(text, inbound(text))).toBeUndefined();
  }
});

it("requires a unique, fresh inbound proof bound to the original share", () => {
  chat(pin, { by: "web" });
  chat(pin, {
    by: "photon",
    photonId: "forged",
    sentAt: new Date().toISOString(),
  });
  chat(pin, inbound(pin, start - 5 * minute));
  chat(pin, inbound(pin.replace("37.774912", "37.774919")));
  const duplicate = inbound(pin);
  update((db) => {
    db.messages.push(db.messages.at(-1)!);
  });
  chat(pin, duplicate);
  const forged = inbound(pin);
  update((db) => {
    db.messages.at(-1)!.photonOrigin!.personId = "other";
  });
  chat(pin, forged);
  update((db) => {
    delete db.photonSpace;
  });
  chat(pin, inbound(pin));
  update((db) => {
    db.photonSpace = paired;
  });
  vi.setSystemTime(start + minute);
  expect(lookup()).toBeUndefined();
});

it("only supplies location for a fresh nearby request from the paired owner", () => {
  chat(pin, inbound(pin));
  vi.setSystemTime(start + 10 * minute);
  expect(locationContext(query, { by: "web" })).toBeUndefined();
  expect(locationContext(query, { by: "photon" })).toBeUndefined();
  expect(locationContext(query, inbound("hello"))).toBeUndefined();
  expect(locationContext(query, inbound(query, start))).toBeUndefined();
  expect(lookup("Write me a short story.")).toBeUndefined();
  expect(lookup("What is on my task list?")).toBeUndefined();
  expect(lookup("Translate ‘nearby’ into French")).toBeUndefined();
  expect(lookup("Find a nearby café in Paris")).toBeUndefined();
  expect(lookup("Don't use my location to find places nearby")).toBeUndefined();
  expect(lookup("Email the cafes near me")).toBeUndefined();
  const other = inbound(query);
  update((db) => {
    db.messages.at(-1)!.photonOrigin!.senderId = "another-line";
  });
  expect(locationContext(query, other)).toBeUndefined();
  expect(lookup()).toMatch(/37\.8\b.*-122\.4\b/);
  update((db) => {
    db.photonSpace = { ...paired, personId: "another-person" };
  });
  const otherOwner = inbound(query);
  update((db) => {
    db.messages.at(-1)!.photonOrigin!.personId = "another-person";
  });
  expect(locationContext(query, otherOwner)).toBeUndefined();
});

it("does not restore a pin after a newer forget", () => {
  const source = inbound(pin);
  chat(pin, source);
  vi.setSystemTime(start + minute);
  expect(lookup()).toBeTruthy();
  const delayed = inbound(pin);
  vi.setSystemTime(start + 2 * minute);
  const forget = "forget my location";
  chat(forget, inbound(forget));
  expect(lookup()).toBeUndefined();
  chat(pin, source);
  chat(pin, delayed);
  expect(lookup()).toBeUndefined();
});

it("keeps raw pins and private history out of planner turns and trace metadata", async () => {
  vi.mocked(think).mockResolvedValue({
    text: "What kind of coffee do you like?",
    usage: { input_tokens: 5, output_tokens: 2 },
    call: undefined,
    args: {},
  });
  async function receive(text: string) {
    const photonId = randomUUID();
    const sentAt = new Date().toISOString();
    const received = recordPhotonInbound({
      type: "message.received",
      data: {
        projectId: config.photon.projectId,
        object: {
          id: photonId,
          createdAt: sentAt,
          platform: "imessage",
          space: { id: paired.spaceId, kind: "direct" },
          sentBy: { id: paired.personId, kind: "human" },
          receivedBy: { id: paired.senderId },
          content: { type: "text", text },
        },
      },
    });
    expect(received).toBe(text);
    return handleInboundText(text, "photon", { photonId, sentAt });
  }
  await receive(google);
  await receive("My location: " + apple);
  expect(think).not.toHaveBeenCalled();
  expect(read().messages.at(-1)?.privateKind).toBe("location");
  expect(JSON.stringify(read())).not.toMatch(precise);
  update((db) => {
    db.messages.push({
      id: "media",
      channel: "photon",
      direction: "out",
      at: new Date().toISOString(),
      privateKind: "media",
      text: "Private attachment marker",
    });
  });
  await receive(query);
  expect(think).toHaveBeenCalledTimes(1);
  const [system, history] = vi.mocked(think).mock.calls[0];
  expect(system).toContain("37.8, -122.4");
  expect(history).toEqual([{ role: "user", content: query }]);
  await receive("What events are scheduled in Seattle?");
  expect(think).toHaveBeenCalledTimes(2);
  expect(vi.mocked(think).mock.calls[1][0]).not.toContain("37.8, -122.4");
  expect(JSON.stringify(vi.mocked(think).mock.calls)).not.toMatch(precise);
  expect(JSON.stringify(vi.mocked(metric).mock.calls)).not.toMatch(/37\.8|122\.4|maps\.|Private location/);
});
