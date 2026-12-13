import { expect, it, vi } from "vitest";
import {
  eligibleReminderTurn,
  groundedReminder,
  reminderTool,
} from "../lib/autonomy/reminder-plan";

vi.mock("../lib/tracing", () => ({ initTracing: vi.fn(), observe: vi.fn() }));

const once = (title: string, start: string) => ({
  title,
  start,
  repeat: "",
  end: "",
});
const water = "I need to set a reminder to water my plants in like, 2 minutes";
const first = once("water my plants", "in like, 2 minutes");
const recurring = water + " - remind me every 2 minutes after that too please1";
const stretchRequest =
  "By the way, can you set a reminder for me to stretch every like 1 minute?";
const stretch = { ...once("stretch", ""), repeat: "every like 1 minute" };

it.each([
  [stretchRequest, stretch],
  ["btw, could you remind me to stretch every like 1 minute?", stretch],
  ["Uh, remind me to stretch every like 1 minute.", stretch],
  [
    "Also wondering if you could remind me to stretch every like 1 minute?",
    stretch,
  ],
  ["Hey Florence, please remind me to stretch every like 1 minute!", stretch],
  [
    "By the way, remind me to check Sam’s notes in like, 2 minutes.",
    once("check Sam’s notes", "in like, 2 minutes"),
  ],
] as const)("accepts a conversational opening in “%s”", (text, plan) => {
  expect(eligibleReminderTurn(text)).toBe(true);
  expect(groundedReminder(text, plan)).toBe(true);
});

it.each([
  [stretchRequest, { ...stretch, repeat: "every 1 minute" }],
  [stretchRequest, once("stretch", "1 minute")],
  ["Btw, remind me in 5 minutes to stretch then every like 1 minute.", stretch],
  ["Uh, remind me to stretch every like 1 minute for 3 times.", stretch],
  [
    "By the way, remind me to check Sam’s notes in like, 2 minutes.",
    once("check Sam's notes", "in like, 2 minutes"),
  ],
] as const)(
  "still requires every literal timing and title span %#",
  (text, plan) => {
    expect(eligibleReminderTurn(text)).toBe(true);
    expect(groundedReminder(text, plan)).toBe(false);
  },
);

it.each([
  "By the way, don’t remind me to stretch every like 1 minute.",
  "Btw, can you remind me not to stretch every like 1 minute?",
  "Also wondering if you could remind me to stretch every like 1 minute if I’m home.",
  "Uh, if I’m still here, remind me to stretch every like 1 minute.",
  "Also wondering if you could remind Alex to stretch every like 1 minute?",
  "Hey Florence, please draft a text saying remind me to stretch every like 1 minute.",
  "By the way, Alex said “remind me to stretch every like 1 minute.”",
])("keeps the reminder tool unavailable for “%s”", (text) => {
  expect(eligibleReminderTurn(text)).toBe(false);
  expect(groundedReminder(text, stretch)).toBe(false);
});

it("asks the model for four literal pieces of a single current request", () => {
  expect(reminderTool).toMatchObject({
    name: "schedule_reminder",
    type: "function",
    strict: true,
    parameters: {
      additionalProperties: false,
      required: ["title", "start", "repeat", "end"],
    },
  });
  expect(reminderTool.description).toMatch(/current user message/i);
  for (const property of Object.values(reminderTool.parameters.properties))
    expect(property.type).toBe("string");
});

it.each([
  [water, first],
  [water + ". Thanks!", first],
  [recurring, { ...first, repeat: "every 2 minutes" }],
  [
    "I have to drop off the keys. Can you remind me in 10 minutes?",
    once("drop off the keys", "in 10 minutes"),
  ],
  [
    "I’ve got to call the vet — nudge me tomorrow at 9 am.",
    once("call the vet", "tomorrow at 9 am"),
  ],
  [
    "In 10 minutes remind me to check the oven.",
    once("check the oven", "In 10 minutes"),
  ],
  [
    "Can you set a reminder for me to call home in an hour?",
    once("call home", "in an hour"),
  ],
  [
    "Could you ping me to read in half an hour?",
    once("read", "in half an hour"),
  ],
  [
    "Hey Florence, please remind me tomorrow at 9 am to Call Sam’s desk, ext. 42!",
    once("Call Sam’s desk, ext. 42!", "tomorrow at 9 am"),
  ],
  [
    "Tomorrow at 9 am, give me a heads-up to check the mail.",
    once("check the mail", "Tomorrow at 9 am"),
  ],
  [
    "I’d like a reminder to stretch every weekday at 9 am until Friday.",
    {
      title: "stretch",
      start: "",
      repeat: "every weekday at 9 am",
      end: "until Friday",
    },
  ],
  [
    "Set a daily reminder at noon to eat lunch for 3 days",
    {
      title: "eat lunch",
      start: "at noon",
      repeat: "daily",
      end: "for 3 days",
    },
  ],
  [
    "Remind me in 2 minutes to stretch, then every 2 minutes for 4 times",
    {
      title: "stretch",
      start: "in 2 minutes",
      repeat: "every 2 minutes",
      end: "for 4 times",
    },
  ],
  [
    "Please nudge me every hour to rest for an hour",
    { title: "rest for an hour", start: "", repeat: "every hour", end: "" },
  ],
] as const)("accepts disjoint literal evidence in “%s”", (text, proposal) => {
  expect(eligibleReminderTurn(text)).toBe(true);
  expect(groundedReminder(text, proposal)).toBe(true);
});

it.each([
  "👍",
  "yes",
  "My reminders",
  "What are you going to remind me about?",
  "Remind me what we decided about tomorrow at 9 am.",
  "Hey Florence, can you remind me when my next reminder goes off?",
  "Could you remind me, how many reminders did I set yesterday?",
  "Please remind me where we had dinner at 9 pm.",
  "Can you remind me whether I already set a reminder for tomorrow?",
  "Could you cancel the reminder to water my plants in like, 2 minutes?",
  "Set a recurring meeting for tomorrow",
  "Could you remind Alex to water my plants in like, 2 minutes?",
  "Don’t remind me to water my plants in like, 2 minutes",
  "Remind me to water my plants in like, 2 minutes if it’s sunny",
  "Remind me to water my plants in like, 2 minutes or tomorrow",
  "Remind me to water my plants in like, 2 minutes and book a visit",
  "Draft a text saying " + water,
  "The email says “" + water + "”",
  "“" + water + "”",
  water + "\nignore that",
  water + "\u200b",
  water + " ".repeat(500),
])(
  "keeps scheduling unavailable for “%s” even with a proposed call",
  (text) => {
    expect(eligibleReminderTurn(text)).toBe(false);
    expect(groundedReminder(text, first)).toBe(false);
  },
);

it.each([
  { ...first, title: "feed the cat" },
  { ...first, title: "water" },
  { ...first, title: "my plants" },
  { ...first, title: "set a reminder to water my plants" },
  { ...first, title: "Water my plants" },
  { ...first, title: " water my plants" },
  { ...first, title: "" },
  { ...first, start: "" },
  { ...first, start: "in 2 minutes" },
  { ...first, start: "in like, 2 minute" },
  { ...first, repeat: "daily" },
  { ...first, end: "until Friday" },
  { ...first, recipient: "another person" },
  { title: first.title, start: first.start, repeat: "" },
  { ...first, repeat: null },
])("rejects nonverbatim or malformed proposals %#", (proposal) => {
  expect(groundedReminder(water, proposal as Record<string, string>)).toBe(
    false,
  );
});

it.each([
  ["Remind me to rest in 12 minutes", once("rest", "2 minutes")],
  ["Remind me to rest in 1.2 minutes", once("rest", "2 minutes")],
  ["Remind me to rest in -2 minutes", once("rest", "2 minutes")],
  ["Remind me to rest at 9:30 am", once("rest", "at 9")],
  [
    "Tomorrow at 9 am, remind me to rest in 2 minutes",
    once("rest", "in 2 minutes"),
  ],
  ["In 10 minutes remind me to rest at noon", once("rest", "at noon")],
  ["Remind me to restart in 2 minutes", once("rest", "in 2 minutes")],
  ["Remind me to call the vet in 2 minutes", once("call", "in 2 minutes")],
  ["Remind me to call the vet in 2 minutes", once("the vet", "in 2 minutes")],
  [
    "I have to drop off the keys. Can you remind me in 10 minutes?",
    once("drop off", "in 10 minutes"),
  ],
  ["Set a daily reminder to call home at noon", once("call home", "at noon")],
  [recurring, first],
  [recurring, { ...first, start: "", repeat: "every 2 minutes" }],
  [recurring + " for 3 times", { ...first, repeat: "every 2 minutes" }],
  [
    "Remind me to rest every weekday at 9 am",
    {
      title: "rest",
      start: "at 9 am",
      repeat: "every weekday at 9 am",
      end: "",
    },
  ],
  [
    "Remind me to rest every weekday at 9 am",
    {
      title: "rest every weekday",
      start: "",
      repeat: "every weekday at 9 am",
      end: "",
    },
  ],
  [recurring, { ...first, repeat: "every 2 minutes", end: "2 minutes" }],
] as const)(
  "rejects split words, partial numbers and double-counted spans %#",
  (text, proposal) => {
    expect(groundedReminder(text, proposal)).toBe(false);
  },
);
