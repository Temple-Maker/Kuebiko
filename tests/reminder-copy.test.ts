import { expect, it } from "vitest";
import {
  cancellationReceipt,
  reminderAlert,
  reminderReceipt,
  reminderTiming,
} from "@/lib/personal/reminder-copy";

const reminder = {
  text: "water my plants",
  createdAt: Date.parse("2026-12-13T23:10:39Z"),
  due: Date.parse("2026-12-13T23:12:39Z"),
  repeat: { label: "every 2 minutes" },
};

it("speaks to the user, with no new phrasing or timing in the stored activity", () => {
  expect(reminderReceipt(reminder)).toBe(
    "I’ll remind you to water your plants every 2 minutes, starting on Sun, Dec 13 at 3:12 PM PST.",
  );
  expect(reminderAlert(reminder.text)).toBe("Time to water your plants.");
  expect(cancellationReceipt(reminder.text, true)).toBe(
    "I canceled the repeating reminder to water your plants.",
  );
  expect(reminder.text).toBe("water my plants");
  expect(reminderTiming(reminder)).toBe(
    "Sun, Dec 13 at 3:12 PM PST · every 2 minutes",
  );
});

it("uses the local calendar across midnight and a clock change", () => {
  const receipt = reminderReceipt({
    text: "call the vet",
    createdAt: Date.parse("2026-03-07T23:50:00-08:00"),
    due: Date.parse("2026-03-08T09:00:00-07:00"),
  });
  expect(receipt).toBe(
    "I’ll remind you to call the vet on Sun, Mar 8 at 9:00 AM PDT.",
  );
});

it("preserves quoted language and bounded schedules", () => {
  expect(reminderAlert("say “my favorite”")).toBe("Time to say “my favorite”.");
  expect(
    reminderReceipt({
      ...reminder,
      repeat: { ...reminder.repeat, remaining: 3 },
    }),
  ).toContain("3 times total");
  expect(
    reminderReceipt({
      ...reminder,
      repeat: { ...reminder.repeat, until: reminder.due + 600000 },
    }),
  ).toContain("until 3:22 PM PST");
});
