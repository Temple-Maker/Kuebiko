import { expect, it } from "vitest";
import { mismatchedSlot } from "@/lib/autonomy/recovery";

function calendar(summary: string, slug: string) {
  return [
    summary,
    "Nothing has been booked. See the full calendar and book on Cal.com.",
    "https://cal.com/" + slug + "/intro",
  ].join("\n");
}

const cedar = calendar(
  "Next openings for Cedar Studio (America/Los_Angeles)\n" +
    "Mon, Dec 14, 9:00 AM PST\nTue, Dec 15, 2:00 PM PST",
  "cedar",
);
const juniper = calendar(
  "Next openings for Juniper Studio (America/Los_Angeles)\n" +
    "Thu, Dec 17, 10:30 AM PST",
  "juniper",
);
const empty = calendar(
  "Cal.com shows no openings for Cedar Studio in the next 14 days (America/Los_Angeles).",
  "cedar",
);
const failed = calendar(
  "I couldn’t check availability for Cedar Studio right now.",
  "cedar",
);
const both = [cedar, juniper];

it.each([
  "Juniper Studio has a Thursday opening at 10:30 am Pacific.",
  "Cedar Studio has Monday at 9 am. Juniper Studio has Thursday at 10:30 am.",
  "Juniper Studio has Thursday at 10:30 AM, while Cedar Studio has Tuesday at 2 PM.",
  "Which provider would you prefer?",
])("keeps a supported comparison or clarification — %s", (reply) => {
  expect(mismatchedSlot(reply, both)).toBe(false);
});

it("allows a date and time without a name for one schedule", () => {
  expect(mismatchedSlot("Dec 17 at 10:30 AM", [juniper])).toBe(false);
});

it("does not apply the schedule check without calendar observations", () => {
  expect(mismatchedSlot("The museum opens at 9 am.", [])).toBe(false);
});

it.each([
  "Cedar Studio has a Thursday opening at 10:30 AM.",
  "Juniper Studio has Monday, Dec 14 at 9 am.",
  "Cedar Studio has Monday at 10:30 am. Juniper Studio has Thursday at 9 am.",
  "Cedar Studio has Monday at 9 am. Juniper Studio has Tuesday at 2 pm.",
  "Cedar Studio and Juniper Studio both have Thursday at 10:30 am.",
  "There’s a Thursday opening at 10:30 am.",
])("falls back for swapped or ambiguous providers — %s", (reply) => {
  expect(mismatchedSlot(reply, both)).toBe(true);
});

it.each([
  "Cedar Studio has Monday at 2 pm.",
  "Dec 15 at 9:00 AM",
  "Cedar Studio has Tuesday, Dec 14 at 9 AM.",
  "Cedar Studio has Nov 14 at 9 AM.",
  "Cedar Studio has Monday at 9 AM and 2 PM.",
  "Cedar Studio has Dec 14 at 9 AM Eastern.",
  "Juniper Studio has Monday at 9 AM.",
  "Monday at 9 AM with Pine Studio.",
  "Cedar Studio has Dec 14, 2030 at 9 AM.",
])("requires every detail to come from one opening — %s", (reply) => {
  expect(mismatchedSlot(reply, [cedar])).toBe(true);
});

it.each([
  "Cedar Studio has Monday, December 14th at 9 a.m. Pacific.",
  "Cedar Studio has Tuesday, Dec 15 at 14:00 PST.",
  "Cedar Studio has Monday at 9 AM and Juniper Studio Thursday at 10:30 AM.",
  "Cedar Studio Monday 9 AM, Juniper Studio Thursday 10:30 AM.",
])("allows a supported Pacific calendar summary — %s", (reply) => {
  expect(mismatchedSlot(reply, both)).toBe(false);
});

it("keeps overlapping names separate and treats punctuation literally", () => {
  const short = juniper.replace("Juniper Studio", "Cedar");
  expect(mismatchedSlot("Cedar Studio Monday at 9 am", [short, cedar])).toBe(false);
  expect(mismatchedSlot("Cedar Studio Thursday at 10:30 am", [short, cedar])).toBe(true);
  const titled = juniper.replace("Juniper Studio", "Dr. Márquez");
  expect(mismatchedSlot("DR. MÁRQUEZ on Thu at 10:30 AM", [titled, cedar])).toBe(false);
});

it.each([
  { outcome: "had no openings", result: empty },
  { outcome: "could not be checked", result: failed },
])("does not borrow a time for a provider that $outcome", ({ result }) => {
  const schedules = [result, juniper];
  const reply = " has a Thursday opening at 10:30 am Pacific.";
  expect(mismatchedSlot("Cedar Studio" + reply, schedules)).toBe(true);
  expect(mismatchedSlot("Juniper Studio" + reply, schedules)).toBe(false);
});
