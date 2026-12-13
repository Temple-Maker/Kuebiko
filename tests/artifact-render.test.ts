import fs from "node:fs";
import { chromium } from "playwright-core";
import { expect, it, vi } from "vitest";
import { renderArtifact } from "@/lib/artifacts/render";
import type { ArtifactDoc } from "@/lib/artifacts/types";

const chrome = [
  process.env.CHROME_PATH,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/usr/bin/chromium",
  chromium.executablePath(),
].find((path) => path && fs.existsSync(path));

const marker = "PrivateCanary";
const onepager: ArtifactDoc = {
  kind: "onepager",
  title: marker + " workshop",
  summary: "Review these examples of literal markup.",
  sections: [
    {
      heading: "Examples",
      items: [
        '<a href="https://example.invalid/">Visit the site</a>',
        '<script>document.title = "PrivateCanary"</script>',
        '<img src="https://example.invalid/missing">',
      ],
    },
  ],
};
const brief: ArtifactDoc = {
  kind: "brief",
  // Exactly 80 Unicode code points, including one astral character.
  title: "PrivateCanary weekly planning brief for the community outreach working group · 📅",
  summary:
    "Set priorities for next week’s workshop. Capture decisions, flag risks and agree on what each team should bring to the next meeting.",
  sections: ["Preparation", "Staffing", "Logistics", "Next steps"].map(
    (heading) => ({
      heading,
      items: [
        "Review the draft schedule with the team and agree on an owner and a deadline for each outstanding task.",
        "Check which resources are available and identify a backup contact for each role before the workshop begins.",
        "Summarize any decisions that need input from the wider group and add them to the agenda for Friday.",
      ],
    }),
  ),
};

it.skipIf(!chrome).each([onepager, brief])(
  "prints a private $kind on a single US Letter page in Chromium",
  async (doc) => {
    vi.stubEnv("CHROME_PATH", chrome);
    try {
      const pdf = Buffer.from(await renderArtifact(doc)).toString("latin1");
      expect(pdf.startsWith("%PDF-")).toBe(true);
      expect(pdf.match(/\/Type\s*\/Page\b/g)).toHaveLength(1);
      const box = pdf.match(/\/MediaBox\s*\[([\d.\s]+)\]/)?.[1];
      expect(box?.trim().split(/\s+/).map(Number)).toEqual([0, 0, 612, 792]);
      expect(pdf).not.toMatch(/\/(?:Link|URI|JavaScript|JS)\b/);
      expect(pdf).not.toMatch(/\/Author\b/);
      // Chromium may encode title metadata as a UTF-16BE hex string.
      const hex = Buffer.from(marker, "utf16le").swap16().toString("hex");
      expect(pdf).not.toContain(marker);
      expect(pdf.toLowerCase()).not.toContain(hex);
    } finally {
      vi.unstubAllEnvs();
    }
  },
  30_000,
);

it.skipIf(!chrome)(
  "rejects unprintable line counts inside the character limits instead of clipping",
  async () => {
    vi.stubEnv("CHROME_PATH", chrome);
    try {
      const item = Array(100).fill("X").join("\n");
      const doc = { ...onepager, sections: [{ heading: "Tall list", items: [item] }] };
      await expect(renderArtifact(doc)).rejects.toThrow(/fit on one readable page/);
    } finally {
      vi.unstubAllEnvs();
    }
  },
  30_000,
);

const long = (limit: number) => marker.padEnd(limit + 1, "x");
const section = (items: unknown[]) => ({ heading: marker, items });
const invalid: [string, unknown][] = [
  ["81 code points in title", { title: brief.title + "!" }],
  ["241 in summary", { summary: long(240) }],
  ["five sections", { sections: Array(5).fill(section(["One"])) }],
  ["41 in heading", { sections: [{ heading: long(40), items: ["One"] }] }],
  [
    "13 total items",
    { sections: [section(Array(7).fill("A")), section(Array(6).fill("B"))] },
  ],
  ["221 in an item", { sections: [section([long(220)])] }],
  [
    "over 1700 in total",
    { sections: Array(4).fill(section(Array(3).fill(long(145)))) },
  ],
  ["blank title", { title: "  " }],
  ["blank summary", { summary: "\n" }],
  ["blank heading", { sections: [{ heading: " ", items: ["One"] }] }],
  ["blank item", { sections: [section(["\t"])] }],
  ["malformed Unicode", { summary: marker + "\uD800" }],
  ["bidirectional override", { title: "\u202e" + marker }],
  ["hidden metadata", { author: marker }],
  ["non-string item", { sections: [section([null])] }],
  ["malformed sections", { sections: marker }],
];

it.each(invalid)(
  "rejects %s without truncating or disclosing input",
  async (_, patch) => {
    const doc = Object.assign({}, onepager, patch);
    const result = Promise.resolve().then(() => renderArtifact(doc));
    await expect(result).rejects.toThrow();
    await expect(result).rejects.not.toThrow(marker);
  },
);
