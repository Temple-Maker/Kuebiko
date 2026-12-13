import { expect, it } from "vitest";
import {
  reminderAnswer,
  reminderQuestion,
} from "../lib/personal/reminder-dialog";

const laundry = "Hey Florence, can you remind me to check the laundry?";
const oven = "Can you remind me in 15 minutes?";
const vet = "Could you remind me to call the vet tomorrow at 8?";
const plants =
  "Hey Florence, could you remind me to water the plants every day?";
const bins =
  "Hey Florence, could you remind me to take the bins out tomorrow at 6 pm or 7 pm?";
const corrected =
  "Remind me in 2 minutes to stretch. Actually, make that 12 minutes.";
const resolve = (text: string, answer: string) =>
  reminderAnswer(text, reminderQuestion(text)!, answer);
const once = (title: string, start: string) => ({
  title,
  start,
  repeat: "",
  end: "",
});

it.each([
  [
    corrected,
    "How long until I remind you to stretch, 2 minutes or 12 minutes?",
    "12 minutes.",
    once("stretch", "12 minutes"),
  ],
  [
    laundry,
    "When should I remind you to check the laundry?",
    "In 15 minutes.",
    once("check the laundry", "In 15 minutes"),
  ],
  [
    oven,
    "What should I remind you about in 15 minutes?",
    "To turn off the oven.",
    once("turn off the oven", "in 15 minutes"),
  ],
  [
    vet,
    "Do you mean 8 AM or 8 PM tomorrow?",
    "AM.",
    once("call the vet", "tomorrow at 8 AM"),
  ],
  [
    plants,
    "What time should I remind you to water the plants every day?",
    "At 9 am.",
    { ...once("water the plants", "At 9 am"), repeat: "every day" },
  ],
  [
    bins,
    "Do you mean 6 pm or 7 pm tomorrow?",
    "7 pm, please.",
    once("take the bins out", "tomorrow at 7 pm"),
  ],
  [
    "Could you remind me to bring the umbrella?",
    "When should I remind you to bring the umbrella?",
    "Tomorrow at 8 am.",
    once("bring the umbrella", "Tomorrow at 8 am"),
  ],
] as const)(
  "asks only for the missing detail in “%s”",
  (text, question, answer, expected) => {
    expect(reminderQuestion(text)).toBe(question);
    expect(reminderAnswer(text, question, answer)).toEqual(expected);
  },
);

it.each([
  [
    "Remind me to do laundry",
    "in 15 minutes",
    once("do laundry", "in 15 minutes"),
  ],
  [
    "Remind me in 10 minutes",
    "check the oven",
    once("check the oven", "in 10 minutes"),
  ],
  [
    "Please ping me in half an hour",
    "Take out the trash",
    once("Take out the trash", "in half an hour"),
  ],
  [
    "Remind me tomorrow at 4 pm",
    "Pick up the keys",
    once("Pick up the keys", "tomorrow at 4 pm"),
  ],
  [
    "Nudge me tomorrow to charge the car",
    "Noon",
    once("charge the car", "tomorrow at Noon"),
  ],
  [
    "Please remind me to read every weekday until Friday",
    "8:30 AM",
    {
      ...once("read", "8:30 AM"),
      repeat: "every weekday",
      end: "until Friday",
    },
  ],
  [
    "Could you remind me every day for 3 days to stretch?",
    "at 9 am",
    { ...once("stretch", "at 9 am"), repeat: "every day", end: "for 3 days" },
  ],
  [
    "Remind me at 8:30 to feed the cat",
    "P.M.",
    once("feed the cat", "at 8:30 PM"),
  ],
  [vet, "8:00 pm", once("call the vet", "tomorrow at 8 PM")],
  [bins, "The second one.", once("take the bins out", "tomorrow at 7 pm")],
  [bins, "at 6pm", once("take the bins out", "tomorrow at 6 pm")],
  [corrected, "in 12 minutes, please", once("stretch", "12 minutes")],
  [corrected, "The first one", once("stretch", "in 2 minutes")],
  [
    "Please remind me to stretch in 5 minutes, actually make it 20 minutes.",
    "the second one",
    once("stretch", "20 minutes"),
  ],
  [laundry, "tomorrow 8 am", once("check the laundry", "tomorrow at 8 am")],
  [laundry, "at noon tomorrow", once("check the laundry", "tomorrow at noon")],
  [
    "Could you remind me to do that in 15 minutes?",
    "Sort the mail.",
    once("Sort the mail", "in 15 minutes"),
  ],
  [
    "Remind me in 15 minutes to do it.",
    "Pack a lunch",
    once("Pack a lunch", "in 15 minutes"),
  ],
  [
    "Can you remind me about that in 30 minutes?",
    "Return the library books",
    once("Return the library books", "in 30 minutes"),
  ],
] as const)(
  "preserves what was already known in “%s” + “%s”",
  (request, answer, expected) => {
    expect(resolve(request, answer)).toEqual(expected);
  },
);

it.each([
  "My reminders",
  "Can you remind me what we decided yesterday?",
  "Cancel my reminder to call home",
  "Don't remind me to call home",
  "My friend says remind me to walk the dog",
  "Draft a text saying remind me in ten minutes",
  "Remind me to do that",
  "Remind me to check the mail every tomorrow",
  "Remind me to go for a walk every on Friday",
  "Could you remind me about it?",
  "Remind me to call home or walk the dog",
  "Remind me to walk the dog and send the invoice",
  "Remind me to walk the dog if it rains",
  "Remind me at 8",
  "Remind me to rest in 10 minutes",
  "Remind me in ten minutes to read",
  "Remind me to stretch at 9 am every day",
  "Remind me to stretch every 20 minutes for an hour",
  "Remind me in 2 minutes to stretch. Actually, make that 12 minutes and send an email.",
  "Remind me in 2 minutes to stretch. Actually, make that 12 minutes. Wait, 20 minutes.",
  "Remind me to stretch at 8 pm or 8:00 pm",
  "Remind me to take a walk every day except Sundays",
  "Remind me to call home\nthen book a visit",
])("does not invent a missing detail for “%s”", (text) => {
  expect(reminderQuestion(text)).toBeUndefined();
  expect(reminderAnswer(text, "When?", "in ten minutes")).toBeUndefined();
});

it("requires the actual question for this request, with no planner-created setup", () => {
  expect(
    reminderAnswer(laundry, reminderQuestion(vet)!, "In 15 minutes."),
  ).toBeUndefined();
  expect(
    reminderAnswer(laundry, "When should I remind you?", "In 15 minutes."),
  ).toBeUndefined();
  expect(
    reminderAnswer(laundry, reminderQuestion(laundry)! + " ", "In 15 minutes."),
  ).toBeUndefined();
});

it.each([
  [laundry, "yes"],
  [laundry, "9 AM?!"],
  [vet, "0 PM"],
  ["Remind me to read at 12", "1:002 pm"],
  [oven, "Do nothing"],
  [oven, "Go ahead"],
  [corrected, "yes"],
  [corrected, "3 minutes"],
  [corrected, "12 hours"],
  [corrected, "12 minutes then every hour"],
  [oven, "Check my reminders"],
  [oven, "to book a visit"],
  [oven, "to submit the form"],
  [oven, "to email someone"],
  ["Remind me to do that in 15 minutes", "It"],
  [laundry, "👍"],
  [laundry, "in 10 or 20 minutes"],
  [laundry, "at 8"],
  [laundry, "in 15 minutes then every 10 minutes"],
  [laundry, "every morning at 9 am"],
  [laundry, "In 15 minutes? "],
  [laundry, "in 2 minutes\nstop"],
  [laundry, "-2 minutes"],
  [laundry, "remind me in 5 minutes to book a ride"],
  [laundry, "he said at 9 pm"],
  [oven, "Yes please"],
  [oven, "Never mind"],
  [oven, "ignore the earlier reminder"],
  [oven, "cancel it"],
  [oven, "send the email"],
  [oven, "To book an appointment and pay"],
  [oven, "To turn off the oven in 30 minutes"],
  [oven, "check the oven every hour"],
  [oven, "my friend says turn off the oven"],
  [oven, "to do that"],
  [oven, "check this"],
  [oven, "To read the email. Then submit it."],
  [oven, "to check www.example.org"],
  [oven, "What time is it?"],
  [oven, "to check the oven\u200b"],
  [plants, "In 15 minutes"],
  [plants, "at 9 am weekly"],
  [plants, "at 9 am until Friday"],
  [vet, "9 pm"],
  [vet, "AM or PM"],
  [vet, "pm and text me"],
  [bins, "8 pm"],
  [bins, "both"],
  [bins, "7 am"],
  [bins, "the second one and every day"],
])("does not act on “%s” followed by “%s”", (request, answer) => {
  expect(resolve(request, answer)).toBeUndefined();
});
