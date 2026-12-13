import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { z } from "zod";
import type { ArtifactDoc } from "./types";

const field = (limit: number) =>
  z
    .string()
    .max(limit * 2)
    .refine(
      (value) =>
        value.trim() !== "" &&
        [...value].length <= limit &&
        !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cs}\p{Bidi_Control}]/u.test(
          value,
        ),
    );
const documentShape = z
  .strictObject({
    kind: z.enum(["onepager", "brief"]),
    title: field(80),
    summary: field(240),
    sections: z
      .array(
        z.strictObject({
          heading: field(40),
          items: z.array(field(220)).min(1).max(12),
        }),
      )
      .min(1)
      .max(4),
  })
  .refine(({ title, summary, sections }) => {
    const items = sections.flatMap((section) => section.items);
    const values = [
      title,
      summary,
      ...sections.map((section) => section.heading),
      ...items,
    ];
    return (
      items.length <= 12 &&
      values.reduce((n, s) => n + [...s].length, 0) <= 1700
    );
  });

// All supplied values go into text nodes. No user data in metadata, CSS or URLs.
const escapeText = (value: string) =>
  value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const blossom = `<svg aria-hidden="true" viewBox="0 0 70 70">
  ${Array.from(
    { length: 8 },
    (_, i) =>
      `<ellipse cx="35" cy="19" rx="10" ry="17" fill="#ee7954" transform="rotate(${45 * i} 35 35)"/>`,
  ).join("")}
  <circle cx="35" cy="35" r="13" fill="#ffdc82"/>
</svg>`;

function markup(doc: ArtifactDoc, size: number) {
  const dense = size <= 13;
  const kind = doc.kind === "brief" ? "Meeting brief" : "One-pager";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>Florence</title>
<style>
  @page { size: letter; margin: 0 }
  * { box-sizing: border-box; margin: 0; padding: 0 }
  body { width: 8.5in; color: #223e36; font: ${size}pt/${dense ? 1.29 : 1.38} "Helvetica Neue", Arial, sans-serif;
    -webkit-print-color-adjust: exact; print-color-adjust: exact }
  article { padding: 2em ${dense ? 34 : 40}pt; overflow-wrap: anywhere }
  header { display: flex; align-items: center; gap: 7pt; padding-bottom: .8em;
    border-bottom: 1.2pt solid #265541 }
  svg { width: 24pt; height: 24pt }
  .brand, h1 { font-family: Georgia, "Times New Roman", serif; font-weight: 400;
    letter-spacing: -.035em; line-height: 1.1 }
  .brand { font-size: 20pt }
  .kind { margin-left: auto; font-size: 10pt; font-weight: 600;
    color: #385e50; letter-spacing: .14em; text-transform: uppercase }
  h1, h2, p, li { white-space: pre-wrap; text-wrap: pretty }
  h1 { margin-top: .62em; font-size: min(2.15em, 36pt); text-wrap: balance; color: #163f32 }
  p { margin-top: .65em; font-size: 1.08em; color: #38564a; line-height: 1.36 }
  section { border-top: .8pt solid #bbccc3; margin-top: ${dense ? ".82em" : "1.1em"}; padding-top: .75em }
  h2 { color: #1d503e; font-size: 1.17em; line-height: 1.2; font-weight: 600;
    letter-spacing: -.018em }
  .number { font-size: .78em; color: #ac4928; font-weight: 600; letter-spacing: .04em }
  .row { display: grid; grid-template-columns: 2em minmax(0, 1fr); align-items: baseline }
  ul { list-style: none }
  li { margin-top: .42em }
  li::before { content: ""; width: .32em; height: .32em; border-radius: 50%;
    background-color: #5c8a74; margin-left: .38em; transform: translateY(-.15em) }
</style></head>
<body><article>
<header>${blossom}<span class="brand">Florence</span>
  ${doc.title.toLowerCase() === kind.toLowerCase() ? "" : `<span class="kind">${kind}</span>`}</header>
<h1 dir="auto">${escapeText(doc.title)}</h1>
<p dir="auto">${escapeText(doc.summary)}</p>
${doc.sections
  .map(
    ({ heading, items }, index) => `<section>
  <div class="row"><span class="number" aria-hidden="true">0${index + 1}</span><h2 dir="auto">${escapeText(heading)}</h2></div>
  <ul>${items.map((item) => `<li class="row"><span dir="auto">${escapeText(item)}</span></li>`).join("")}</ul>
</section>`,
  )
  .join("")}
</article></body></html>`;
}

export async function renderArtifact(doc: ArtifactDoc): Promise<Uint8Array> {
  const parsed = documentShape.safeParse(doc);
  if (!parsed.success) throw new Error("Invalid one-page document.");
  const systemChrome =
    process.platform === "darwin"
      ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
      : "/usr/bin/chromium";
  const browser = await chromium.launch({
    executablePath:
      process.env.CHROME_PATH ||
      (existsSync(systemChrome) ? systemChrome : chromium.executablePath()),
    headless: true,
    timeout: 10_000,
    args: [
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND",
    ],
    env: {
      HOME: process.env.HOME,
      PATH: process.env.PATH,
      TMPDIR: process.env.TMPDIR,
    },
  });
  try {
    const page = await browser.newPage({
      javaScriptEnabled: false,
      offline: true,
      serviceWorkers: "block",
      viewport: { width: 816, height: 1056 },
    });
    await page.route("**/*", (route) => route.abort());
    await page.emulateMedia({ media: "print" });
    page.setDefaultTimeout(3000);

    // Measure actual line wrapping at print size. Allow a pixel for rounding.
    // Keep all content in normal flow, with no clipping or page ranges.
    for (const size of [19, 17, 15.5, 14, 13, 12, 11]) {
      await page.setContent(markup(parsed.data, size));
      const box = await page.locator("article").boundingBox();
      if (!box || box.height > 1055) continue;
      const pdf = await page.pdf({
        preferCSSPageSize: true,
        printBackground: true,
        tagged: true,
      });
      if (pdf.toString("latin1").match(/\/Type\s*\/Page\b/g)?.length === 1)
        return pdf;
    }
    throw new Error("The document does not fit on one readable page.");
  } finally {
    await browser.close();
  }
}
