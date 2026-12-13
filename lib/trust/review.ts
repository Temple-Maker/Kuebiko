import { clinic, pay } from "../accounts";
import type { Observation } from "../agent/browser";

export function review(page: Observation, chore: string) {
  const payment = chore === pay;
  const buttons = page.controls.filter(
    (c) =>
      c.type === "submit" &&
      c.label === (payment ? "Confirm payment" : "Submit dispute"),
  );
  if (
    buttons.length !== 1 ||
    page.controls.length !== 2 ||
    !page.controls.some((c) => c.type === "a" && c.label === "Edit details")
  )
    throw Error("I stopped because the confirmation controls changed.");
  const lines = page.text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  const exact = (name: string, expected: string) => {
    const rows = lines.filter((line) => line.startsWith(name + ":"));
    if (rows.length !== 1 || rows[0] !== name + ": " + expected)
      throw Error(
        "I stopped because the " + name.toLowerCase() + " didn’t match.",
      );
  };
  exact("Provider", clinic);
  exact("Total", payment ? "$45.00" : "$0.00");
  exact("Invoice", payment ? "BS-104" : "BS-105");
  exact("Autopay", "Off");
  if (payment) {
    const cards = lines.filter((line) => line.startsWith("Card "));
    if (cards.length !== 1 || cards[0] !== "Card ending in 4242")
      throw Error("I couldn’t verify the test card.");
  } else exact("Reason", "Duplicate of BS-104 for the same session.");
  return {
    ref: buttons[0].ref,
    payee: clinic,
    amountUsd: payment ? 45 : 0,
    action: payment ? "payment" : "dispute",
  };
}
