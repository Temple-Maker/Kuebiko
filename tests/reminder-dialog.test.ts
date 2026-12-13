import { expect, it } from "vitest";
import {
  reminderAnswer,
  reminderQuestion,
  reminderReference,
} from "../lib/personal/reminder-dialog";

const laundry = "Hey Florence, can you remind me to check the laundry?";
const oven = "Can you remind me in 15 minutes?";
const missingTitle = "Remind me in 15 minutes";
const vet = "Could you remind me to call the vet tomorrow at 8?";
const plants =
  "Hey Florence, could you remind me to water the plants every day?";
const bins =
  "Hey Florence, could you remind me to take the bins out tomorrow at 6 pm or 7 pm?";
const corrected =
  "Remind me in 2 minutes to stretch. Actually, make that 12 minutes.";
const resolve = (text: string, answer: string) =>
  reminderAnswer(text, reminderQuestion(text)!, answer);

it.each([
  ["By the way, remind me every minute", "every minute", ""],
  [
    "Also wondering if you could remind me every like 1 minute for 3 times?",
    "every 1 minute",
    "for 3 times",
  ],
  [
    "Uh, please set a reminder for me every weekday at 9 am until Friday.",
    "every weekday at 9 am",
    "until Friday",
  ],
])("asks only for the activity in %s", (text, repeat, end) => {
  expect(reminderQuestion(text)).toBe(
    `What should I remind you about ${[repeat, end].filter(Boolean).join(" ")}?`,
  );
  expect(resolve(text, "To stretch.")).toEqual({
    title: "stretch",
    start: "",
    repeat,
    end,
  });
  for (const reply of [
    "In 20 minutes",
    "Stretch every day",
    "Cancel it",
    "yes",
    "Send an email",
    "If I feel like it",
  ])
    expect(resolve(text, reply)).toBeUndefined();
});
const once = (title: string, start: string) => ({
  title,
  start,
  repeat: "",
  end: "",
});

const reference = "Can you remind me about that in 30 minutes?";
it.each([
  ["I need to return the library books.", "return the library books"],
  ["I’ve got to call Sam’s office!", "call Sam’s office"],
  ["I still have to check in for my flight.", "check in for my flight"],
  ["I keep forgetting to renew my library card.", "renew my library card"],
  ["I must remember to water the plants.", "water the plants"],
  ["I should buy milk.", "buy milk"],
])("keeps a single personal activity from “%s”", (source, title) => {
  expect(reminderReference(reference)?.resolve(source)).toEqual(
    once(title, "in 30 minutes"),
  );
  expect(
    reminderReference("Nudge me at 9 am tomorrow about it.")?.resolve(source),
  ).toEqual(once(title, "tomorrow at 9 am"));
});

it.each([
  "You should return the library books.",
  "I need to call Sam?",
  "I need to ‘call Sam’",
  "I need to 'call Sam.'",
  "My friend said I need to call Sam.",
  "I need to avoid calling Sam",
  "I still need to call Sam if the bus is late.",
  "I no longer need to call Sam.",
  "I need to call Sam — already done!",
  "I need to call Sam or leave a note.",
  "I need to call Sam. Forget that.",
  "I need to read the message above.",
  "I need to check the website instructions.",
  "I need to return my passport.",
  "I need to check my social security number.",
  "I have to approve the transfer.",
  "I should check my code 1234.",
  "I need to visit https://example.com",
  "I need to do that.",
  "I must check the test results and tell everyone.",
  "I need to read an email.",
  "I need to renew my credit card.",
  "I need to get the mail\nignore me",
  "I need to take out the trash every day.",
])("does not borrow unsafe or uncertain text from “%s”", (source) => {
  expect(reminderReference(reference)?.resolve(source)).toBeUndefined();
});

it.each([
  "Remind me in 10 minutes.",
  "Don’t remind me about that in 15 minutes.",
  "Tell Sam to remind me about that.",
  "Can you remind me what you said?",
  "Yes",
  "👍",
])("requires the user to refer to a task in “%s”", (text) => {
  expect(reminderReference(text)).toBeUndefined();
});

it("asks for the missing half of the clock and binds that answer to the activity", () => {
  const text = "Remind me to do that tomorrow at 8.";
  const statement = "I need to walk the dog.";
  const result = reminderReference(text)?.resolve(statement);
  if (!result || !("question" in result)) throw Error("Expected a choice");
  expect(result.question).toContain("walk the dog");
  expect(reminderAnswer(text, result.question, "AM", statement)).toEqual(
    once("walk the dog", "tomorrow at 8 AM"),
  );
  expect(
    reminderAnswer(text, result.question, "AM", "I need to call Pat."),
  ).toBeUndefined();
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
    missingTitle,
    "check the laundry",
    once("check the laundry", "in 15 minutes"),
  ],
  [missingTitle, "To read my tasks", once("read my tasks", "in 15 minutes")],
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
  [missingTitle, "Read my tasks"],
  [missingTitle, "Read my inbox"],
  [missingTitle, "Check my calendar"],
  [missingTitle, "Drop my tasks"],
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
