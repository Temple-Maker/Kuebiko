import { beforeEach, expect, it, vi } from "vitest";
import { resolvePublicUrl, safeWebUrl } from "@/lib/autonomy/urls";

const lookup = vi.hoisted(() => vi.fn());
vi.mock("node:dns/promises", () => ({ lookup, default: { lookup } }));

const raw = "HTTPS://Forms.Sample-Shop.org:443/profile/../book?page=2";
const canonical = "https://forms.sample-shop.org/book?page=2";
const ipv4 = { address: "93.184.216.34", family: 4 };
const ipv6 = { address: "2606:4700:4700::1111", family: 6 };

beforeEach(() => {
  lookup.mockReset();
  const fetch = vi.fn().mockRejectedValue(Error("HTTP disabled"));
  vi.stubGlobal("fetch", fetch);
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    expect(fetch).not.toHaveBeenCalled();
  };
});

it("canonicalizes HTTPS and preserves ordinary queries without DNS", () => {
  expect(safeWebUrl(raw)).toBe(canonical);
  expect(safeWebUrl("https://sample-shop.org")).toBe(
    "https://sample-shop.org/",
  );
  for (const url of [
    "https://docs.google.com/forms/d/e/1FAIpQLScSample/viewform?usp=sf_link",
    "https://forms.gle/SamplePath",
    "https://sample-shop.org/authors?name=Casey%20Smith",
  ])
    expect(safeWebUrl(url)).toBe(url);
  expect(lookup).not.toHaveBeenCalled();
});

it("rejects malformed origins, local names and all IP literals before DNS", async () => {
  for (const host of [
    "localhost",
    "LOCALHOST.",
    "app.localhost",
    "%6cocalhost",
    "local-host.com",
    "localhost.company.org",
    "LOCALHOST。localdomain",
    "127.0.0.1.nip.io",
    "service.localtest.me",
    "printer.bogon",
    "printer",
    "printer.local",
    "metadata.google.internal",
    "home.arpa",
    "dummy.invalid",
    "clinic.test",
    "name.onion",
    "a..org",
    "a.org.",
    "sample_shop.org",
    "x".repeat(64) + ".org",
    "-bad.org",
    "127.1",
    "2130706433",
    "0x7f000001",
    "0177.0.0.1",
    "93.184.216.34",
    "[::1]",
    "[::ffff:127.0.0.1]",
    "[2606:4700:4700::1111]",
  ]) {
    const url = "https://" + host + "/";
    expect(safeWebUrl(url), host).toBeUndefined();
    expect(await resolvePublicUrl(url), host).toBeUndefined();
  }
  expect(lookup).not.toHaveBeenCalled();
});

it("keeps credentials, secret parameters and fragments out of the browser", () => {
  for (const url of [
    "not a URL",
    "file:///tmp/test",
    "data:text/plain,hello",
    "http://sample-shop.org",
    "https://sample-shop.org:8080/",
    "https://alice:pass@sample-shop.org",
    "https://alice@sample-shop.org",
    "https://@sample-shop.org",
    "https://sample-shop.org/%0A",
    "https://sample-shop.org/verify#",
    "https://sample-shop.org/token/sample",
    "https://sample-shop.org/?target=https%3A%2F%2Fprinter.local",
    "https://sample-shop.org/?q=Bearer%20sample",
    "https://sample-shop.org/?q=eyJabc.a.b",
    "https://sample-shop.org/?%2574oken=sample",
    "https://sample-shop.org/?access_code=sample",
    "https://sample-shop.org/?q=foo%26client_secret%3Dsample",
    canonical + "#section",
    canonical + "#access_token=sample",
    canonical + "&token=sample",
    canonical + "&Access_Token=sample",
    canonical + "&api%5Fkey=sample",
    canonical + "&password=sample",
    canonical + "&X-Amz-Signature=sample",
  ]) {
    expect(safeWebUrl(url), url).toBeUndefined();
  }
});

it("checks all addresses on every lookup and rejects mixed public and private answers", async () => {
  lookup
    .mockResolvedValueOnce([ipv4, ipv6])
    .mockResolvedValueOnce([ipv4, { address: "10.0.0.8", family: 4 }]);
  expect(await resolvePublicUrl(raw)).toBe(canonical);
  expect(lookup).toHaveBeenCalledWith(
    "forms.sample-shop.org",
    expect.objectContaining({ all: true }),
  );
  expect(await resolvePublicUrl(raw)).toBeUndefined();
  expect(lookup).toHaveBeenCalledTimes(2);
});

it("rejects non-public IPv4 and IPv6 even alongside a global address", async () => {
  for (const address of [
    "0.0.0.0",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "192.168.1.1",
    "192.0.2.5",
    "192.0.0.1",
    "192.88.99.5",
    "198.18.0.1",
    "198.51.100.2",
    "203.0.113.3",
    "172.31.255.255",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:7f00:1",
    "::ffff:192.168.1.1",
    "::ffff:8.8.8.8",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "2001::1",
    "2001:2::1",
    "3fff::1",
    "fc00::1",
    "fe80::1",
    "ff02::1",
    "2001:db8::1",
  ]) {
    const family = address.includes(":") ? 6 : 4;
    lookup.mockResolvedValueOnce([ipv6, { address, family }]);
    expect(await resolvePublicUrl(raw), address).toBeUndefined();
  }
});

it("fails closed on missing, malformed or unsuccessful DNS answers", async () => {
  lookup
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ family: 4, address: "bad" }])
    .mockResolvedValueOnce([{ family: 6, address: "93.184.216.34" }])
    .mockRejectedValueOnce(Error("no answer"));
  for (let i = 0; i < 4; i++)
    expect(await resolvePublicUrl(raw)).toBeUndefined();
});

it("times out an unresolved lookup without contacting the destination", async () => {
  vi.useFakeTimers();
  lookup.mockImplementationOnce(() => new Promise(() => {}));
  const result = resolvePublicUrl(raw);
  await vi.runAllTimersAsync();
  expect(await result).toBeUndefined();
});
