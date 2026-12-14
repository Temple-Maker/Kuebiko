// GGRC Ongoing Intake Contact 9-25-2. IDs follow the visible labels and
// widget positions. Several PDF tooltips point to the wrong printed line.
// Page 1 fields 32–35 belong to the office. Page 3 has no widgets.
type Answers = Record<string, string>;
type Fields = Map<number, string>;
type Reader = (value: string, fields: Fields) => boolean;

const labels = new Map<string, Reader>();
const textChecks = new Map<number, ((value: string) => boolean) | undefined>();
const exclusive: number[][] = [];
const key = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/[‐‑–-]/g, " ")
    .replace(/\s+/g, " ");

function register(names: string, reader: Reader) {
  for (const name of names.split("|")) labels.set(key(name), reader);
}

// Keep explicit unchecked choices until validation so aliases and
// contradictory instructions cannot overwrite an earlier answer.
function put(fields: Fields, id: number, value: string) {
  if (fields.has(id)) return false;
  fields.set(id, value);
  return true;
}

const name = (v: string) =>
  v.length <= 100 &&
  /^\p{L}[\p{L}\p{M}.'’ -]*$/u.test(v) &&
  !/\b(?:or|and)\b|^(?:yes|no|unknown|skip|none|unsure|not sure|not known)$/i.test(
    v,
  );
const phone = (v: string) =>
  v.split(/[,/]/).every((part) => {
    const n = part.trim().replace(/\s*(?:ext\.?|x)\s*\d{1,7}$/i, "");
    const digits = n.replace(/\D/g, "").length;
    return (
      digits >= 7 &&
      digits <= 15 &&
      /^\+?(?:\(\d{1,5}\)|\d)[\d .()-]*\d$/.test(n) &&
      !/[()]/.test(n.replace(/\(\d{1,5}\)/g, ""))
    );
  });
const email = (v: string) =>
  v
    .split(",")
    .every((s) => /^[^\s,@<>]+@[^\s,@<>.]+(?:\.[^\s,@<>.]+)+$/.test(s.trim()));

function validDob(v: string) {
  const iso = /^(\d{4})-(\d\d)-(\d\d)$/.exec(v);
  const us = /^(\d{1,2})([/-])(\d{1,2})\2(\d{4})$/.exec(v);
  const named = /^([a-z]+)\.? (\d{1,2}),? (\d{4})$/i.exec(v);
  const months =
    "january february march april may june july august september october november december".split(
      " ",
    );
  const month = named?.[1].toLowerCase();
  const [y, m, d] = iso
    ? [+iso[1], +iso[2], +iso[3]]
    : us
      ? [+us[4], +us[1], +us[3]]
      : named
        ? [
            +named[3],
            months.findIndex((x) => x === month || x.slice(0, 3) === month) + 1,
            +named[2],
          ]
        : [0, 0, 0];
  const date = new Date(Date.UTC(y, m - 1, d));
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() + 1 === m &&
    date.getUTCDate() === d
  );
}

function text(id: number, names: string, valid?: (v: string) => boolean) {
  textChecks.set(id, valid);
  register(names, (v, fields) => (!valid || valid(v)) && put(fields, id, v));
}

function yesNo(names: string, yes: number, no?: number) {
  if (no) exclusive.push([yes, no]);
  register(names, (v, fields) => {
    if (!/^(?:yes|no)$/i.test(v) || fields.has(yes) || (no && fields.has(no)))
      return false;
    if (v.toLowerCase() === "yes") return put(fields, yes, "On");
    return no ? put(fields, no, "On") : put(fields, yes, "");
  });
}

function options(
  names: string,
  choices: Record<number, string>,
  multiple = false,
) {
  if (!multiple) exclusive.push(Object.keys(choices).map(Number));
  const ids = new Map<string, number>();
  for (const [id, aliases] of Object.entries(choices)) {
    for (const alias of aliases.split("|")) ids.set(key(alias), Number(id));
  }
  register(names, (v, fields) => {
    const values = multiple ? v.split(/\s*(?:,|&|\band\b)\s*/i) : [v];
    return values.every((part) => {
      const id = ids.get(key(part));
      return id !== undefined && put(fields, id, "On");
    });
  });
}

options("county|applicant county", {
  1: "San Francisco|San Francisco County|SF",
  2: "Marin|Marin County",
  3: "San Mateo|San Mateo County",
});
register(
  "applicant|applicant name|applicant full name|applicant legal name|full legal name",
  (v, fields) => {
    const parts = v.split(/\s+/);
    return (
      parts.length === 2 &&
      name(v) &&
      parts.every(name) &&
      !/^(?:mr|mrs|ms|dr)\.?$/i.test(parts[0]) &&
      !/^(?:jr|sr|ii|iii|iv)\.?$/i.test(parts[1]) &&
      put(fields, 4, parts[0]) &&
      put(fields, 6, parts[1])
    );
  },
);
text(
  4,
  "first|first name|legal first name|applicant first name|given name",
  name,
);
text(5, "middle|middle name|legal middle name|applicant middle name", name);
text(
  6,
  "last|last name|legal last name|applicant last name|surname|family name",
  name,
);
text(7, "other legal names|other legal names used|other names");
text(
  8,
  "dob|date of birth|birth date|birthdate|applicant dob|applicant date of birth",
  validDob,
);
text(9, "age|age in years|applicant age", (v) =>
  /^(?:0|[1-9]\d?|1[0-2]\d)(?: years?)?$/i.test(v),
);
text(10, "gender at birth|sex at birth|birth gender");
text(11, "pronouns|preferred pronouns|applicant pronouns");
const physical = (v: string) =>
  !/\bp\.?\s*o\.?\s*box\b|\bpost office box\b/i.test(v);
text(
  12,
  "address|applicant address|physical address|applicant physical address|home address",
  physical,
);
text(13, "legal address|applicant legal address", physical);
text(14, "mailing address|applicant mailing address");
yesNo("unhoused|applicant unhoused", 15);
text(
  16,
  "phone|phone number|phone numbers|applicant phone|applicant phone number|applicant phone numbers",
  phone,
);
text(
  17,
  "email|email address|email addresses|applicant email|applicant email address|applicant email addresses",
  email,
);
text(18, "birthplace|place of birth|applicant birthplace");
text(
  19,
  "language|preferred language|applicant language|applicant preferred language",
);
yesNo(
  "interpreter|interpreter needed|needs interpreter|applicant interpreter|applicant interpreter needed",
  20,
);
text(
  21,
  "regional center|prior regional center|previous regional center|regional center history|previous center",
);
for (const prefix of [
  "parent",
  "other adult",
  "parent/other adult",
  "guardian",
  "third party",
  "referrer",
]) {
  const start = prefix === "third party" || prefix === "referrer" ? 27 : 22;
  text(start, prefix + "|" + prefix + " name", name);
  text(start + 1, prefix + " address");
  text(
    start + 2,
    prefix + " phone|" + prefix + " phone number|" + prefix + " phone numbers",
    phone,
  );
  text(
    start + 3,
    prefix +
      " email|" +
      prefix +
      " email address|" +
      prefix +
      " email addresses",
    email,
  );
  text(start + 4, prefix + " language|" + prefix + " preferred language");
}

options(
  "submitter|submitted by|person submitting|person submitting this form|submitter role",
  {
    36: "self|adult applicant|adult applicant (self)",
    37: "parent of minor|parent of a minor",
    38: "legal guardian of minor|legal guardian of a minor|conservator of adult|conservator of an adult|legal guardian of minor or conservator of adult",
    39: "parent of unconserved adult|parent of an unconserved adult",
    40: "third party",
  },
);
const areas = {
  41: "intellectual disability",
  42: "cerebral palsy",
  43: "epilepsy",
  44: "autism",
  45: "closely related condition|related disabling condition|disabling condition closely related to intellectual disability",
};
options(
  "area of concern|areas of concern|concern checkboxes|nature of inquiry",
  areas,
  true,
);
for (const [id, names] of Object.entries(areas)) yesNo(names, Number(id));
text(
  46,
  "concern|concerns|other concern|other concerns|concern description|other diagnosis|other concerns or diagnoses",
);
text(47, "lives with|who lives with the applicant|household|living situation");
text(
  48,
  "daily supports|supports needed|daily supports needed|support needs|daily living supports",
);
text(
  49,
  "support providers|support provider|who provides support|who provides these supports|caregivers",
);
yesNo("special education|special ed|participated in special education", 50, 51);
text(52, "education category|special education category|special ed category");
options("classroom|classroom type|type of classroom", {
  53: "mainstream|inclusion|mainstream/inclusion",
  54: "inclusion with aide|inclusion with aides|inclusion with aide(s)",
  55: "special day class",
});
yesNo("diploma|diploma received", 56);
yesNo("certificate|certificate of completion", 57);
options("credential|education credential", {
  56: "diploma|diploma received",
  57: "certificate of completion",
});
yesNo("worked|has worked|ever worked|work history", 58, 59);
text(60, "employer|employers|workplace|where worked|work location");
text(61, "duties|job duties|work duties|responsibilities");
yesNo(
  "dor|department of rehabilitation|worked with dor|worked with department of rehabilitation",
  62,
  63,
);
text(
  64,
  "dor details|dor office and counselor|dor office|rehabilitation counselor|dor counselor",
);
yesNo(
  "mental health diagnoses|mental health diagnosis|known mental health diagnoses",
  65,
  66,
);
text(
  67,
  "mental health details|mental health diagnosis details|mental health diagnoses details",
);
text(
  68,
  "behaviors|concerning behaviors|behavior concerns|behavioral concerns",
);

/** Recognize a reply even if it needs correction. Never search inside a value. */
export function looksLikeIntakeAnswers(input: string): boolean {
  return (
    typeof input === "string" &&
    input.split(/[;\r\n]/).some((part) => {
      const colon = part.indexOf(":");
      return colon > 0 && labels.has(key(part.slice(0, colon)));
    })
  );
}

// The first field in each row is a No checkbox. The rest are its follow-ups.
const exclusions = [
  [51, 52],
  [59, 60, 61],
  [63, 64],
  [66, 67],
];

function consistent(fields: Fields) {
  return (
    exclusive.every(
      (group) => group.filter((id) => fields.get(id) === "On").length <= 1,
    ) &&
    exclusions.every(
      ([no, ...details]) =>
        !fields.has(no) || !details.some((id) => fields.has(id)),
    )
  );
}

function validValue(v: string) {
  return (
    typeof v === "string" &&
    !!v.trim() &&
    v.length <= 600 &&
    !/[\p{C}\p{Zl}\p{Zp}]|(?<!\d):|:(?!\d)|https?:\/\/|www\./iu.test(v)
  );
}

function merge(
  previous: Readonly<Answers>,
  edits: Fields,
): Answers | undefined {
  const fields: Fields = new Map();
  for (const [field, value] of Object.entries(previous)) {
    const id = Number(field);
    if (
      !/^[1-9]\d?$/.test(field) ||
      id > 68 ||
      (id >= 32 && id <= 35) ||
      !validValue(value)
    )
      return;
    const check = textChecks.get(id);
    if (textChecks.has(id) ? check && !check(value) : value !== "On") return;
    fields.set(id, value);
  }
  if (!consistent(fields)) return;
  for (const group of exclusive) {
    if (group.some((id) => edits.get(id) === "On")) {
      for (const id of group) fields.delete(id);
    }
  }
  for (const [no, ...details] of exclusions) {
    if (edits.has(no)) for (const id of details) fields.delete(id);
  }
  for (const [id, value] of edits) {
    if (value === "") fields.delete(id);
    else fields.set(id, value);
  }
  return consistent(fields) ? Object.fromEntries(fields) : undefined;
}

/** Validate the whole message before applying any edits to a copy of the draft. */
export function parseIntakeAnswers(
  input: string,
  previous: Readonly<Answers> = {},
): Answers | undefined {
  if (
    typeof input !== "string" ||
    !input ||
    input.length > 12000 ||
    /[\p{C}\p{Zl}\p{Zp}]/u.test(input.replace(/[\r\n]/g, ""))
  )
    return;
  const fields: Fields = new Map();
  const seen = new Set<Reader>();
  for (const line of input.split(/\r\n?|\n/)) {
    if (!line.trim()) continue;
    for (const part of line.trim().replace(/;$/, "").split(";")) {
      const match = /^([^:]+):\s*(.+)$/.exec(part.trim());
      if (!match) return;
      const reader = labels.get(key(match[1]));
      const value = match[2].trim();
      if (
        !reader ||
        seen.has(reader) ||
        !validValue(value) ||
        !reader(value, fields)
      )
        return;
      seen.add(reader);
    }
  }
  if (!fields.size || !consistent(fields)) return;
  return merge(previous, fields);
}
