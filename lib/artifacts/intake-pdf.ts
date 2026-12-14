import { createHash } from "node:crypto";
import {
  PDFDict,
  PDFDocument,
  type PDFFont,
  PDFName,
  type PDFTextField,
  StandardFonts,
  rgb,
} from "pdf-lib";

const blankHash =
  "6796a553f8c9760998f20e8f0c6df59b51e4979ce116ca897b3616f59de91792";

export function matchesIntakePdf(bytes: Uint8Array): boolean {
  return createHash("sha256").update(bytes).digest("hex") === blankHash;
}

// The form uses independent checkboxes even for mutually exclusive choices.
const exclusive = [
  [1, 2, 3],
  [36, 37, 38, 39, 40],
  [50, 51],
  [53, 54, 55],
  [56, 57],
  [58, 59],
  [62, 63],
  [65, 66],
];
const checkboxes = new Set([...exclusive.flat(), 15, 20, 41, 42, 43, 44, 45]);

function validate(fields: Readonly<Record<string, string>>) {
  if (
    !fields ||
    typeof fields !== "object" ||
    Array.isArray(fields) ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(fields))
  ) {
    throw new Error("Invalid intake answers.");
  }
  const answers = new Map<number, string>();
  for (const key of Reflect.ownKeys(fields)) {
    if (
      typeof key !== "string" ||
      !/^[1-9]\d?$/.test(key) ||
      Number(key) > 68
    ) {
      throw new Error("Unknown intake field.");
    }
    const id = Number(key);
    if (id >= 32 && id <= 35)
      throw new Error("Office-only fields cannot be filled.");
    const value = Object.getOwnPropertyDescriptor(fields, key)?.value;
    if (
      typeof value !== "string" ||
      !value.trim() ||
      /[\p{C}\p{Zl}\p{Zp}]/u.test(value)
    ) {
      throw new Error(`Field ${id} requires printable single-line text.`);
    }
    if (checkboxes.has(id) && value !== "On") {
      throw new Error(`Field ${id} must be On or omitted.`);
    }
    answers.set(id, value);
  }
  for (const group of exclusive) {
    if (group.filter((id) => answers.has(id)).length > 1) {
      throw new Error(`Select only one of fields ${group.join(", ")}.`);
    }
  }
  return answers;
}

function fillText(field: PDFTextField, text: string, font: PDFFont) {
  const { width, height } = field.acroField.getWidgets()[0].getRectangle();
  // A PDF Tj run advances by the glyph widths without pair kerning. Summing
  // individual advances avoids clipping, e.g. for repeated AV pairs.
  let advance = 0;
  try {
    for (const char of text) {
      advance += font.widthOfTextAtSize(char, 1);
      if (advance * 9 > width - 4) break;
    }
  } catch {
    // The encoder's own error includes part of the private answer.
    throw new Error(
      `Field ${field.getName()} contains text the form font cannot display.`,
    );
  }
  const size = Math.min(12, Math.floor((width - 4) / advance));
  if (size < 9 || font.heightAtSize(size) > height - 4) {
    throw new Error(
      `Field ${field.getName()} is too long to fit at a readable size.`,
    );
  }
  field.setText(text);
  field.setFontSize(size);
  // pdf-lib names the font Helvetica in the generated appearance stream.
  // Keep the form's original /Helv alias for future edits in PDF readers.
  const appearance = field.acroField.getDefaultAppearance()!;
  field.updateAppearances(font);
  field.acroField.setDefaultAppearance(appearance);
}

export async function fillIntakePdf(
  bytes: Uint8Array,
  fields: Readonly<Record<string, string>>,
  options: { demo?: boolean } = {},
): Promise<Uint8Array> {
  const answers = validate(fields);
  const source = Uint8Array.from(bytes);
  if (!matchesIntakePdf(source))
    throw new Error("Expected the original blank intake PDF.");
  const pdf = await PDFDocument.load(source, { updateMetadata: false });
  const form = pdf.getForm();
  const font = pdf.embedStandardFont(StandardFonts.Helvetica);
  for (const [id, value] of answers) {
    if (checkboxes.has(id)) {
      const box = form.getCheckBox(String(id));
      // Keep the original /On artwork. Add an empty normal /Off stream so
      // the checked box can also be cleared in readers needing both states.
      const widget = box.acroField.getWidgets()[0];
      const normal = widget.getAppearances()?.normal;
      if (!(normal instanceof PDFDict) || !normal.has(PDFName.of("On"))) {
        throw new Error(`Missing checkbox appearance for field ${id}.`);
      }
      if (!normal.has(PDFName.of("Off"))) {
        const { width, height } = widget.getRectangle();
        const blank = pdf.context.formXObject([], {
          BBox: [0, 0, width, height],
        });
        normal.set(PDFName.of("Off"), pdf.context.register(blank));
      }
      box.check();
    } else {
      fillText(form.getTextField(String(id)), value, font);
    }
  }
  if (options.demo === true) {
    const label = "Fictional demo";
    for (const page of pdf.getPages()) {
      page.drawText(label, {
        font,
        size: 11,
        color: rgb(0.6, 0.12, 0.08),
        x: page.getWidth() - 36 - font.widthOfTextAtSize(label, 11),
        y: 19,
      });
    }
  }
  // Save only the appearances we explicitly changed. Regenerating the whole
  // form would replace original check marks and untouched field appearances.
  return pdf.save({ updateFieldAppearances: false });
}
