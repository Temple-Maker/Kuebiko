import { expect, it, vi, beforeEach } from "vitest";
import {
  phoneResearch,
  savedSources,
  sourceEnvelope,
} from "@/lib/adapters/research-reply";
import { config } from "@/lib/config";
import type { Message } from "@/lib/store";

beforeEach(() => {
  const prior = config.appUrl;
  config.appUrl = "https://home.example.org";
  const network = vi
    .fn()
    .mockRejectedValue(Error("unexpected network request"));
  vi.stubGlobal("fetch", network);
  return () => {
    config.appUrl = prior;
    vi.unstubAllGlobals();
    expect(network).not.toHaveBeenCalled();
  };
});
const body =
  "Marigold has handmade tortillas.\n\nLotus makes its own dumplings.";
const lead = "Web research · A couple solid options in town:\n\n";
const closing =
  "\n\nIf you want, I can narrow this to the best ones near a neighborhood, or by cheap vs nicer.";
const base = "https://cafe.example.org/menu";
const second = "https://example.org?tag=sit%20down&tag=patio";
const raw = [
  lead + body + closing,
  base + "?utm_source=openai",
  base,
  second + "&utm_medium=referral&fbclid=abc",
].join("\n");
const clean = [base, second];
const record: Message = {
  id: "r",
  text: body,
  direction: "out",
  at: new Date().toISOString(),
  channel: "photon",
  researchLinks: clean,
};

it("preserves the recommendations, order and exact query bytes while removing attribution", () => {
  expect(phoneResearch(raw, "r", "Where should I eat?")).toEqual({
    text: body,
    researchLinks: clean,
  });
  expect(sourceEnvelope(record)).toBe(
    ["Web research · " + body, ...clean].join("\n"),
  );
  expect(
    savedSources({ ...record, researchLinks: undefined, text: raw }),
  ).toEqual(expect.arrayContaining(clean));
  expect(phoneResearch(raw, "r", "include links")?.text).toBe(
    body + "\n\n" + clean.join("\n"),
  );
  expect(phoneResearch(raw, "r", "no links please")?.text).toBe(body);
});

it.each([
  "https://home.example.org/watch/a",
  "https://example.org/reset",
  base + "?key=secret",
  base + "?%2574oken=secret",
  base + "?next=/watch",
  base + "\n" + second,
])("won't promote a rejected link from stored metadata (%s)", (url) => {
  expect(savedSources({ ...record, researchLinks: [url] })).toBeUndefined();
});

it("preserves functional calendars, unverified facts and unrelated mail", () => {
  const mixed =
    "Web research · No price confirmed.\nhttps://cal.com/river/walk";
  expect(phoneResearch(mixed, "r", "When?")?.text).toBe(
    mixed.slice("Web research · ".length),
  );
  expect(
    phoneResearch("Subject: A new idea\n\n" + raw, "r", "Hi"),
  ).toBeUndefined();
  expect(sourceEnvelope({ ...record, direction: "in" })).toBe(body);
});
