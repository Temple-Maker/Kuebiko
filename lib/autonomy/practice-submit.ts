import { practiceValues } from "./field-copy";

// The signed handler owns the durable, one-use claim for the question.
// This mock receiver exists only for that attempt, after Chromium closes.
export async function simulateOnce(suffix: string): Promise<boolean> {
  if (typeof suffix !== "string" || !/^01[0-9]{2}$/.test(suffix)) return false;
  const phone = "202555" + suffix;
  const values = await practiceValues(phone);
  if (!values) return false;

  // Simulate the four text fields reaching a local inbox. The disabled
  // checkbox must be absent. No browser action or transport is involved.
  const inbox: URLSearchParams[] = [];
  inbox.push(new URLSearchParams(Array.from(values)));
  const [attempt] = inbox;
  return (
    inbox.length === 1 &&
    attempt.size === 4 &&
    attempt.get("tel") === phone &&
    attempt.get("text") === "" &&
    attempt.get("email") === "" &&
    attempt.get("textarea") === "" &&
    !attempt.has("checkbox")
  );
}
