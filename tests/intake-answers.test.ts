import { expect, it } from "vitest";
import {
  looksLikeIntakeAnswers,
  parseIntakeAnswers as parse,
} from "../lib/artifacts/intake-answers";

it("parses only explicit fields from the short message", () => {
  expect(
    parse(
      "Applicant: Maya Bell; County: San Francisco; Parent: Alex Bell; Language: English",
    ),
  ).toEqual({
    1: "On",
    4: "Maya",
    6: "Bell",
    19: "English",
    22: "Alex Bell",
  });
});

it("matches page one including both contact columns and leaves office fields blank", () => {
  const values = parse(
    [
      "County: Marin County;",
      "First name: María José",
      "Middle name: Q.",
      "Last name: De León",
      "Other legal names: María O’Neil",
      "DOB: 02/29/2016",
      "Age: 10",
      "Gender at birth: female",
      "Pronouns: she/her",
      "Address: Test City",
      "Legal address: 1 Sample St",
      "Mailing address: PO Box 5",
      "Unhoused: Yes",
      "Phone: (415) 555-0123",
      "Email: example@example.org",
      "Birthplace: Boston, MA",
      "Language: Spanish",
      "Interpreter needed: YES",
      "Previous regional center: No",
      "Parent: A. León",
      "Parent address: 2 Sample Blvd",
      "Parent phone: +1 415 555 0124",
      "Parent email: adult@example.org",
      "Parent language: Spanish",
      "Third-party name: P. Grey",
      "Third party address: 3 Sample Rd",
      "Third party phone: 415.555.0134",
      "Third party email: other@example.org",
      "Third party language: English",
    ].join("\r\n"),
  );
  expect(values).toEqual({
    2: "On",
    4: "María José",
    5: "Q.",
    6: "De León",
    7: "María O’Neil",
    8: "02/29/2016",
    9: "10",
    10: "female",
    11: "she/her",
    12: "Test City",
    13: "1 Sample St",
    14: "PO Box 5",
    15: "On",
    16: "(415) 555-0123",
    17: "example@example.org",
    18: "Boston, MA",
    19: "Spanish",
    20: "On",
    21: "No",
    22: "A. León",
    23: "2 Sample Blvd",
    24: "+1 415 555 0124",
    25: "adult@example.org",
    26: "Spanish",
    27: "P. Grey",
    28: "3 Sample Rd",
    29: "415.555.0134",
    30: "other@example.org",
    31: "English",
  });
});

it("uses printed page two positions even where the tooltips are inaccurate", () => {
  expect(
    parse(
      [
        "Submitter: Parent of minor",
        "Areas of concern: Intellectual disability, Cerebral palsy, Epilepsy and Autism",
        "Closely related condition: yes",
        "Other concerns: Communication",
        "Lives with: Family",
        "Daily supports: A reminder at 8:30",
        "Support providers: Family",
        "Special education: Yes",
        "Education category: Example",
        "Classroom: inclusion with aides",
        "Diploma: yes",
        "Certificate: no",
        "Worked: yes",
        "Employer: Sample Company",
        "Duties: Packing",
        "DOR: yes",
        "DOR details: Example Office",
        "Mental health diagnoses: yes",
        "Mental health details: See supplied record",
        "Behaviors: None",
      ].join("; "),
    ),
  ).toEqual({
    37: "On",
    41: "On",
    42: "On",
    43: "On",
    44: "On",
    45: "On",
    46: "Communication",
    47: "Family",
    48: "A reminder at 8:30",
    49: "Family",
    50: "On",
    52: "Example",
    54: "On",
    56: "On",
    58: "On",
    60: "Sample Company",
    61: "Packing",
    62: "On",
    64: "Example Office",
    65: "On",
    67: "See supplied record",
    68: "None",
  });
});

it("distinguishes a No checkbox from an unchecked single box", () => {
  expect(
    parse(
      "County: San Mateo; Unhoused: no; Interpreter: no; Special ed: no; Worked: no; DOR: no; Mental health diagnoses: no",
    ),
  ).toEqual({
    3: "On",
    51: "On",
    59: "On",
    63: "On",
    66: "On",
  });
});

it("never derives age, authority, a diagnosis, a declaration or a checkbox from a description", () => {
  expect(
    parse(
      "DOB: 2016-01-09\nParent: Alex Bell\nConcerns: Possible autism\nEmployer: Sample\nMental health details: None",
    ),
  ).toEqual({
    8: "2016-01-09",
    22: "Alex Bell",
    46: "Possible autism",
    60: "Sample",
    67: "None",
  });
  expect(parse("Date of birth: May 1, 2020")).toEqual({ 8: "May 1, 2020" });
});

it.each([
  ["Submitter: Adult applicant (self)", "36"],
  ["Submitted by: Conservator of adult", "38"],
  ["Submitter: Parent of unconserved adult", "39"],
  ["Submitter: Third-party", "40"],
  ["Classroom: mainstream/inclusion", "53"],
  ["Classroom: special day class", "55"],
  ["Certificate of completion: yes", "57"],
])("maps the explicit choice %s", (text, id) => {
  expect(parse(text)).toEqual({ [id]: "On" });
});

it.each([
  "Applicant: Jordan",
  "Applicant: Jordan Lee Smith",
  "Applicant: Alex Bell; Last name: Smith",
  "County: Alameda",
  "County: Marin; County: San Mateo",
  "Submitter: parent",
  "Consent: yes",
  "DOB: 02/29/2023",
  "DOB: 03/12/10",
  "Age: maybe 7",
  "Phone: 123",
  "Email: not an email",
  "Address: PO Box 4",
  "Parent name:",
  "Applicant: First Last, County: Marin",
  "No labels",
  "35: anything",
  "UCI: 123",
  "Intake specialist: Example",
  "Date of intake: 2001-01-01",
  "GGRC Comments: no",
  "__proto__: On",
  "Interpreter needed: maybe",
  "DOR: No; DOR details: Office",
  "Autism: no; Areas of concern: Autism",
  "Areas of concern: Epilepsy or Autism",
  "Diploma: yes; Certificate: yes",
  "Applicant: Not sure",
  "Parent: Yes",
  "Age: 999",
  "worked: no; duties: packing",
  "Special education: no; education category: other",
  "Mental health diagnoses: no; Mental health details: example",
  "Concerns: http://example.org",
])(
  "rejects the entire answer set on malformed or conflicting input %s",
  (text) => {
    expect(parse("Language: English; " + text)).toBeUndefined();
  },
);

it("rejects empty input and controls", () => {
  expect(parse(" \n")).toBeUndefined();
  expect(parse("Language: English\u0000")).toBeUndefined();
  expect(parse("Language: English\u202e")).toBeUndefined();
});

it("updates an immutable draft and preserves omitted fields", () => {
  const previous = Object.freeze({
    1: "On",
    4: "Maya",
    6: "Bell",
    19: "English",
  });
  expect(
    parse("Last name: Rivera; county: Marin; Pronouns: she/her", previous),
  ).toEqual({
    2: "On",
    4: "Maya",
    6: "Rivera",
    11: "she/her",
    19: "English",
  });
  expect(parse("County: Marin; DOB: invalid", previous)).toBeUndefined();
  expect(parse(" \n ", previous)).toBeUndefined();
  expect(previous).toEqual({ 1: "On", 4: "Maya", 6: "Bell", 19: "English" });
});

it("replaces each selected exclusive option without clearing unrelated ones", () => {
  const initial = parse(
    "County: Marin; Submitter: self; Classroom: inclusion; Diploma: yes; Autism: yes",
  )!;
  const revised = parse(
    "County: SF; Submitter: third party; Classroom: special day class; Certificate: yes",
    initial,
  );
  expect(revised).toEqual({ 1: "On", 40: "On", 44: "On", 55: "On", 57: "On" });
  expect(parse("Diploma: no", revised)).toEqual(revised);
  expect(parse("Diploma: yes; Certificate: yes", revised)).toBeUndefined();
});

it("clears single checkboxes explicitly, including the very last one", () => {
  const previous = parse(
    "Unhoused: yes; Interpreter: yes; Areas of concern: Autism, Epilepsy",
  )!;
  const edited = parse("Unhoused: no; Interpreter: no; Autism: no", previous);
  expect(edited).toEqual({ 43: "On" });
  expect(parse("Epilepsy: no", edited)).toEqual({});
  expect(parse("Interpreter needed: no")).toEqual({});
  expect(
    parse("Interpreter: no; Needs interpreter: yes", previous),
  ).toBeUndefined();
});

it("removes stale dependent details and refuses contradictory edits in either direction", () => {
  const initial = parse(
    [
      "Language: English",
      "Special ed: yes",
      "Education category: Example",
      "Worked: yes",
      "Employer: Example",
      "Duties: Packing",
      "DOR: yes",
      "DOR details: Example",
      "Mental health diagnoses: yes",
      "Mental health details: Example",
    ].join("; "),
  )!;
  const edited = parse(
    "Special ed: no; Worked: no; DOR: no; Mental health diagnoses: no",
    initial,
  );
  expect(edited).toEqual({
    19: "English",
    51: "On",
    59: "On",
    63: "On",
    66: "On",
  });
  expect(parse("Employer: New Company", edited)).toBeUndefined();
  expect(parse("Employer: New Company; Worked: no", initial)).toBeUndefined();
  expect(parse("Employer: New Company; Worked: yes", edited)).toEqual({
    19: "English",
    51: "On",
    58: "On",
    60: "New Company",
    63: "On",
    66: "On",
  });
});

it("never imports forbidden or invalid fields from a previous draft", () => {
  for (const id of [
    "32",
    "33",
    "34",
    "35",
    "69",
    "01",
    "unknown",
    "__proto__",
  ]) {
    expect(parse("County: SF", { [id]: "On" })).toBeUndefined();
  }
  expect(parse("County: Marin", { 20: "Off" })).toBeUndefined();
  expect(parse("County: Marin", { 8: "Feb 30, 2024" })).toBeUndefined();
});

it("routes malformed values for correction whenever a field starts with a known label", () => {
  for (const s of [
    "DOB:",
    "hello;  Third-party phone: wrong",
    "Unknown: bad\r\nAGE IN YEARS : ?",
    "Interpreter: unsure",
    "County: ;",
  ]) {
    expect(looksLikeIntakeAnswers(s)).toBe(true);
    expect(parse(s)).toBeUndefined();
  }
  expect(looksLikeIntakeAnswers("County: San Mateo")).toBe(true);
  for (const s of [
    "",
    "my DOB is tomorrow",
    "Meet at 9:30",
    "Unknown: DOB: today",
    "UCI: 123",
    "32: yes",
  ]) {
    expect(looksLikeIntakeAnswers(s)).toBe(false);
  }
});
