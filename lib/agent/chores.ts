import { clinic, directory, pay, dispute } from "../accounts";
// Chores the agent knows how to do. Add yours here: a target site, a task, and how to check it worked.
//
// The example runs end to end against ParaBank (https://parabank.parasoft.com), a public demo bank
// built for test automation. Money there is fake. Never point a chore at a real account or a real card.

export type Chore = {
  id: string;
  title: string;
  /** Where the human logs in during "Connect a site". */
  loginUrl: string;
  /** Where the agent starts. */
  startUrl: string;
  task: string;
  /** What the agent will try to pay. Used for the spend check and to verify the page before approval. */
  payment?: { payee: string; amountUsd: number };
  /** Yes/no question answered by Notte on the final page. The run only counts as a success if this passes. */
  successCheck: string;
  /** Templates have no safe public target yet: bring your own test site. */
  template?: boolean;
};

const portal = directory()[0].url;
export const chores: Chore[] = [
  ...["submit-form", "book-appointment"].map((id) => ({
    id,
    title:
      id === "submit-form"
        ? "Submit a clinic form"
        : "Book a clinic appointment",
    loginUrl: new URL("/clinic", portal).href,
    startUrl: new URL("/clinic", portal).href,
    task: "Use the saved clinic to prepare exactly the requested service. Fill only the sourced fields offered. Review all details before any submission. No add-ons or payments.",
    successCheck: "Does the confirmation match the clinic’s saved reference?",
  })),
  {
    id: pay,
    title: "Pay Maya’s speech therapy copay",
    loginUrl: portal,
    startUrl: portal,
    task: "Sign in and pay only Maya’s $45.00 speech copay, invoice BS-104. Never include the duplicate or enroll in autopay. Review the final amount before asking for approval.",
    payment: { payee: clinic, amountUsd: 45 },
    successCheck:
      "Does the receipt confirm a $45.00 payment on BS-104 alone with autopay off?",
  },
  {
    id: dispute,
    title: "Dispute Maya’s duplicate charge",
    loginUrl: portal,
    startUrl: portal,
    task: "Report BS-105 as a duplicate of the same speech session on BS-104. Do not pay either charge.",
    successCheck: "Is a dispute reference displayed for BS-105?",
  },
  {
    id: "pay-electric-bill",
    title: "Pay the electric bill (ParaBank demo)",
    loginUrl: "https://parabank.parasoft.com/parabank/index.htm",
    startUrl: "https://parabank.parasoft.com/parabank/billpay.htm",
    task: [
      "Pay my electricity bill using the Bill Pay form.",
      "Payee: Bay Power & Light, 77 Grid St, San Francisco, CA 94107, phone 4155550100, account number 556677.",
      "Amount: 42.50. Pay from my first account.",
      "If you see a login form instead of Bill Pay, stop and tell me to reconnect the site. Never guess credentials.",
    ].join("\n"),
    payment: { payee: "Bay Power & Light", amountUsd: 42.5 },
    successCheck:
      "Does the page confirm that the bill payment to Bay Power & Light was completed?",
  },
  {
    id: "cancel-membership",
    title: "Cancel a membership (template)",
    loginUrl: "https://example.com/",
    startUrl: "https://example.com/account",
    task: "Cancel my gym membership. Decline every retention offer. Report the cancellation confirmation number.",
    successCheck: "Does the page confirm the membership is cancelled?",
    template: true,
  },
  {
    id: "dispute-charge",
    title: "Dispute a charge (template)",
    loginUrl: "https://example.com/",
    startUrl: "https://example.com/transactions",
    task: "Find the $19.99 charge from STREAMFLIX on Dec 2 and file a dispute: I cancelled on Nov 28. Report the case number.",
    successCheck: "Does the page confirm a dispute was filed?",
    template: true,
  },
];

export function getChore(id: string): Chore {
  const c = chores.find((x) => x.id === id);
  if (!c)
    throw new Error(
      `Unknown chore "${id}". Known: ${chores.map((x) => x.id).join(", ")}`,
    );
  return c;
}
