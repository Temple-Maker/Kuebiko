import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  decodePDFRawStream,
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFName,
  PDFRawStream,
  PDFTextField,
} from "pdf-lib";
import { describe, expect, it } from "vitest";
import { fillIntakePdf, matchesIntakePdf } from "../lib/artifacts/intake-pdf";

it("rejects other PDFs even when field names match", async () => {
  const other = await PDFDocument.create();
  other.getForm().createTextField("4").addToPage(other.addPage());
  const data = await other.save();
  expect(matchesIntakePdf(data)).toBe(false);
  await expect(fillIntakePdf(data, { 4: "Sample" })).rejects.toThrow(
    /original blank/,
  );
});

// Policy checks run independently of the local PDF and before any parsing.
const invalid: [string, unknown, RegExp][] = [
  ["unexpected key", { PrivateMarker: "a" }, /Unknown/],
  ["padded ID", { "01": "On" }, /Unknown/],
  ["invalid ID", { 69: "Sample" }, /Unknown/],
  ["invalid type", { 4: true }, /printable/],
  ["unchecked value", { 1: "Off" }, /omitted/],
  ["mistyped checkbox", { 45: "yes" }, /omitted/],
  ["empty text", { 4: "  " }, /printable/],
  ["line break", { 68: "PrivateMarker\ntext" }, /printable/],
  ["direction override", { 4: "PrivateMarker\u202e" }, /printable/],
  ["unpaired surrogate", { 6: "PrivateMarker\ud800" }, /printable/],
  ["bad container", ["PrivateMarker"], /Invalid/],
  ...[32, 33, 34, 35].map((id): [string, unknown, RegExp] => [
    `office field ${id}`,
    { [id]: "PrivateMarker" },
    /Office-only/,
  ]),
];
it.each(invalid)(
  "rejects %s without exposing answers",
  async (_, input, pattern) => {
    const result = fillIntakePdf(
      new Uint8Array(),
      input as Record<string, string>,
    );
    await expect(result).rejects.toThrow(pattern);
    await expect(result).rejects.not.toThrow("PrivateMarker");
  },
);

it.each([
  [1, 3],
  [36, 40],
  [50, 51],
  [53, 55],
  [56, 57],
  [58, 59],
  [62, 63],
  [65, 66],
])("rejects incompatible choices %i and %i", async (a, b) => {
  await expect(
    fillIntakePdf(new Uint8Array(), { [a]: "On", [b]: "On" }),
  ).rejects.toThrow(/only one/);
});

const local =
  process.env.KUEBIKO_INTAKE_PDF ||
  join(homedir(), "Downloads", "Ongoing_Intake_Contact_9-25-2.pdf");
const source = existsSync(local) ? readFileSync(local) : undefined;
const blank = source && matchesIntakePdf(source) ? source : undefined;

function links(pdf: PDFDocument) {
  return pdf.getPages().flatMap(
    (page) =>
      page.node
        .Annots()
        ?.asArray()
        .map((ref) => pdf.context.lookup(ref, PDFDict))
        .filter(
          (annotation) =>
            annotation.get(PDFName.of("Subtype")) === PDFName.of("Link"),
        )
        .map((link) => link.toString()) ?? [],
  );
}

describe.skipIf(!blank)("local original blank", () => {
  it("requires an exact match, including bytes after the PDF trailer", () => {
    expect(matchesIntakePdf(blank!)).toBe(true);
    expect(matchesIntakePdf(Buffer.concat([blank!, Buffer.of(0)]))).toBe(false);
  });

  it("keeps pages, links, original order, editable fields and rendered states", async () => {
    const original = await PDFDocument.load(blank!);
    const fields = original.getForm().getFields();
    const answers: Record<string, string> = {
      1: "On",
      37: "On",
      41: "On",
      44: "On",
      59: "On",
    };
    for (const field of fields) {
      const id = field.getName();
      if (field instanceof PDFTextField && !(+id >= 32 && +id <= 35)) {
        answers[id] = id === "4" ? "Amélie (A) O’Neil" : `Test ${id}`;
      }
    }
    const result = await fillIntakePdf(blank!, answers);
    const pdf = await PDFDocument.load(result);
    const form = pdf.getForm();
    expect(matchesIntakePdf(blank!)).toBe(true);
    expect(matchesIntakePdf(result)).toBe(false);
    expect(pdf.getPageCount()).toBe(3);
    expect(links(pdf)).toEqual(links(original));
    expect(links(pdf)).toHaveLength(2);
    expect(pdf.getPages().map((p) => p.node.Contents()?.toString())).toEqual(
      original.getPages().map((p) => p.node.Contents()?.toString()),
    );
    expect(form.getFields()).toHaveLength(68);
    expect(form.getFields().map((f) => f.getName())).toEqual(
      fields.map((f) => f.getName()),
    );
    for (const [id, value] of Object.entries(answers)) {
      const field = form.getField(id);
      expect(field.isReadOnly()).toBe(false);
      const widget = field.acroField.getWidgets()[0];
      if (field instanceof PDFTextField) {
        expect(field.getText()).toBe(value);
        expect(widget.getAppearances()?.normal).toBeInstanceOf(PDFRawStream);
        expect(field.acroField.getDefaultAppearance()).toMatch(
          /\/Helv (9|1[0-2]) Tf/,
        );
      } else {
        expect(form.getCheckBox(id).isChecked()).toBe(true);
        expect(widget.getAppearanceState()).toBe(PDFName.of("On"));
        const normal = widget.getAppearances()!.normal as PDFDict;
        for (const state of ["On", "Off"]) {
          expect(normal.lookup(PDFName.of(state))).toBeInstanceOf(PDFRawStream);
        }
      }
    }
    expect(form.getCheckBox("2").isChecked()).toBe(false);
    for (const id of ["32", "33", "34", "35"]) {
      expect(form.getTextField(id).getText()).toBeUndefined();
    }
    form.getCheckBox("1").uncheck();
    form.getTextField("4").setText("Revised");
    const edited = (await PDFDocument.load(await pdf.save())).getForm();
    expect(edited.getCheckBox("1").isChecked()).toBe(false);
    expect(edited.getTextField("4").getText()).toBe("Revised");
  });

  it("marks every demo page and preserves the original widgets", async () => {
    const result = await fillIntakePdf(blank!, { 3: "On" }, { demo: true });
    const pdf = await PDFDocument.load(result);
    expect(pdf.getForm().getCheckBox("3").isChecked()).toBe(true);
    const hex = Buffer.from("Fictional demo").toString("hex");
    for (const page of pdf.getPages()) {
      const streams = page.node.lookup(PDFName.of("Contents"), PDFArray);
      const last = streams.lookup(streams.size() - 1, PDFRawStream);
      const content = Buffer.from(decodePDFRawStream(last).decode()).toString(
        "latin1",
      );
      expect(content.toLowerCase()).toContain(hex);
    }
  });

  it("rejects clipping, tiny text and unsupported glyphs without leaking input", async () => {
    for (const value of [
      "PrivateMarker" + "W".repeat(22),
      "PrivateMarker🌷",
      "AV".repeat(15),
    ]) {
      const result = fillIntakePdf(blank!, { 4: value });
      await expect(result).rejects.toThrow(/fit|display/);
      await expect(result).rejects.not.toThrow("PrivateMarker");
    }
  });
});
