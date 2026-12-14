import { beforeEach, expect, it, vi } from "vitest";
import { photonParts, sendPhotonParts } from "@/lib/adapters/photon-links";

const dns = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup: dns }));

const app = "https://home.example.org";
const key = "reply-123";
const answer = "Web research · The museum is open weekdays.\nThe park is open daily.";
const museum = "https://museum.example.org/plan-your-visit";
const park = "https://parks.example.org/trails/";
const reply = [answer, museum, park].join("\n");
const unchanged = (text: string) => [{ text, key }];

beforeEach(() => {
  dns.mockReset().mockRejectedValue(new Error("offline"));
  const fetch = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", fetch);
  return () => {
    vi.unstubAllGlobals();
    expect(fetch).not.toHaveBeenCalled();
    expect(dns).not.toHaveBeenCalled();
  };
});

it("separates only complete public citations, in order, without repeating a source", () => {
  const parts = photonParts(reply + "\n" + museum, key, app);
  expect(parts.map((p) => p.text)).toEqual([answer, museum, park]);
  expect(parts[0].key).toBe(key);
  expect(new Set(parts.map((p) => p.key)).size).toBe(3);
  expect(photonParts(reply, key, app)).toEqual(parts);
  expect(photonParts(reply, "another-reply", app)[1].key).not.toBe(parts[1].key);
});

it("handles four aggregated sources with opaque retry keys inside the Photon limit", () => {
  const sources = [museum, park, "https://city.example.org", "https://example.org/hours.html"];
  const parts = photonParts([answer, ...sources].join("\n"), "r".repeat(255), app);
  expect(parts.map((p) => p.text)).toEqual([answer, ...sources]);
  for (const part of parts.slice(1)) {
    expect(part.key).toMatch(/^[\x21-\x7e]{1,255}$/);
    expect(part.key).not.toMatch(/example|museum|https/i);
  }
});

it("requires caller approval of each exact URL outside the research format", () => {
  const note = "Suggested stops";
  const text = [note, museum, park].join("\n");
  expect(photonParts(text, key, app)).toEqual(unchanged(text));
  expect(photonParts(text, key, app, [museum])).toEqual(unchanged(text));
  expect(photonParts(text, key, app, [museum, park]).map((p) => p.text)).toEqual([
    note,
    museum,
    park,
  ]);
  expect(photonParts(museum, key, app, [museum])).toEqual(unchanged(museum));
});

it.each([
  "Watch live\n" + app + "/watch/abc",
  "Reply yes or no. Watch live " + app,
  "Open your calendar file\n" + app + "/api/calendar?event=abc",
  "Mail draft\n" + museum,
  "Web research · \n" + museum,
  "Web research · See this " + museum + "\n" + park,
  answer + "\n" + museum + " (source)",
  answer + "\n[" + museum + "](" + park + ")",
  answer + "\n" + museum + "\nMore follows",
  [answer, museum, park, museum, park, museum, park, museum].join("\n"),
])("leaves ordinary messages and ambiguous citation lists intact", (text) => {
  expect(photonParts(text, key, app)).toEqual(unchanged(text));
});

it.each([
  app,
  app + "/news",
  "https://sub.home.example.org/news",
  "https://office.example.org/watch/abc",
  "https://office.example.org/APPROVAL/abc",
  "https://office.example.org/approve/abc",
  "https://office.example.org/api/calendar?event=abc",
  "https://office.example.org/calendar/abc",
  "https://office.example.org/appointment.ics",
  "https://office.example.org/login",
  "https://office.example.org/replay/abc",
  "https://office.example.org/private/abc",
  "https://office.example.org/access-token/abc",
  "https://viewer.notte.cc/static/viewer",
  "https://app.traceroot.ai/traces",
  "https://app.cal.com/video/abc",
  "https://docs.google.com/document/d/abc/edit",
  "https://bit.ly/abcd",
  "https://office.example.org/5c82407e-8fc2-4adc-a37f-ecf2c44fe3a5",
  "https://office.example.org/abcdefghijklmnopqrstuv123",
  "https://office.example.org/?watch=abc",
  "https://office.example.org/?token=abc",
  "https://office.example.org/?year=2026",
  "https://office.example.org/#secret",
  "https://office.example.org/%77atch/key",
  "https://office.example.org/\u200bwatch",
  "https://office.example.org/a/../visit",
  "https://office.example.org//other.example.org",
  "https://127.0.0.1/news",
  "https://[::1]/news",
  "https://localhost/news",
  "https://secret.local/news",
  "https://127-0-0-1.sslip.io/news",
  "https://xn--bcher-kva.example.org/news",
  "https://user:pass@office.example.org/",
  "https://office.example.org:443/news",
  "https://office.example.org/" + "visit/".repeat(40),
  "http://office.example.org/news",
])(
  "keeps private, ambiguous and unsafe URLs inline even alongside approved sources (%s)",
  (url) => {
    for (const body of [answer, "Suggested stops"]) {
      const text = [body, url, museum].join("\n");
      expect(photonParts(text, key, app, [url, museum])).toEqual(unchanged(text));
    }
  },
);

it("fails closed if the app address is unavailable", () => {
  expect(photonParts(reply, key, "")).toEqual(unchanged(reply));
});

it("sends sequentially and returns the receipt of the original reply", async () => {
  let sending = false;
  const sent: string[] = [];
  const receipt = await sendPhotonParts(reply, key, app, async (part) => {
    expect(sending).toBe(false);
    sending = true;
    await Promise.resolve();
    sent.push(part.text);
    sending = false;
    return { id: part.key };
  });
  expect(sent).toEqual([answer, museum, park]);
  expect(receipt).toEqual({ id: key });
});

it.each([0, 1])(
  "stops after a failure at part %i without sending more or retrying",
  async (index) => {
    const send = vi.fn(async ({ text }: { text: string }) => {
      if (text === [answer, museum][index]) throw new Error("unavailable");
    });
    await expect(sendPhotonParts(reply, key, app, send)).rejects.toThrow("unavailable");
    expect(send).toHaveBeenCalledTimes(index + 1);
  },
);
