import { it, expect } from "vitest";
import { actionIntent } from "@/lib/autonomy/jobs";
import { unsupportedReceipt } from "@/lib/autonomy/recovery";
it.each([
  "Did you submit the Example Office form?",
  "Why didn't the Example Office form submit?",
  "Did that go through at Example Office?",
  "Did you book the appointment?",
  "What happened with the form?",
  "Why did it fail?",
])("keeps a past action question out of browser dispatch: %s", (text) => {
  expect(actionIntent(text, "submit")).toBeUndefined();
});
it.each([
  "Take a look at https://example.org/submit",
  "How do I submit this form?",
  "Can you check whether I should submit?",
  "Please don't submit or book",
  "Do not enter my phone number",
])("never shares answers on a read: %s", (text) => {
  expect(actionIntent(text, "submit")).toBe("read");
});
it("separates filling from submitting", () => {
  expect(actionIntent("Can you fill it out, but don't submit?", "submit")).toBe(
    "fill",
  );
  expect(actionIntent("Can you submit the form for me?", "submit")).toBe(
    "submit",
  );
  expect(actionIntent("Book a free appointment", "book")).toBe("book");
  expect(actionIntent("Look here https://example.org/book", "book")).toBe(
    "read",
  );
});
it.each([
  "Your card was charged.",
  "Yes, that went through.",
  "I'll resubmit the form for you.",
  "Would you like me to retry and pay the fee for you?",
])("does not let the model invent a receipt or retry: %s", (result) => {
  expect(unsupportedReceipt(result, "Why did that fail?")).toBe(true);
});
