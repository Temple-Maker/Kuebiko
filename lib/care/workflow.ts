import { createHash } from "node:crypto";
import { clinic } from "../accounts";
import type { Action, Observation } from "../agent/browser";
import type { DB, Run } from "../store";
import { demo } from "../portal/fixture";
import { booking, form, type CareRequest } from "./types";
import {
  availableSlots,
  reviewLines,
  serviceLabel,
  validNotes,
} from "./clinic";

export function careHash(care: CareRequest) {
  // Bind to every value the clinic will receive. Never persist raw form data
  // in a chat approval object or accept a new slot under an old approval.
  return createHash("sha256")
    .update(
      JSON.stringify([
        care.kind,
        care.child,
        care.parent,
        care.email,
        care.detail,
        care.slot?.id,
        care.slot?.start,
        care.slot?.label,
      ]),
    )
    .digest("hex");
}

export function checkRequest(
  db: DB,
  userId: string,
  chore: string,
  care: CareRequest,
) {
  const people = db.families[userId]?.facts.people;
  const source = db.families[userId]?.sources.find(
    (m) => m.id === people?.source,
  );
  if (
    !source ||
    !source.body.includes(
      "Parent: " + care.parent + ". Child: " + care.child + ".",
    ) ||
    care.email !== demo.email ||
    care.child !== "Maya Bell" ||
    care.parent !== demo.card_holder_name ||
    !validNotes(care.detail) ||
    care.detail.length > 180 ||
    /(?:\d[ -]*){13,19}|https?:|www\./i.test(care.detail)
  )
    return "I can only submit the test family's saved details and a short note. Leave out links and card numbers.";
  if (care.kind === "book") {
    const slot = care.slot;
    if (
      chore !== booking ||
      !slot ||
      !availableSlots(db).some(
        (s) =>
          s.id === slot.id && s.start === slot.start && s.label === slot.label,
      )
    )
      return "I couldn’t reserve that time. Ask for available appointments again.";
  } else if (
    chore !== form ||
    !["intake", "records"].includes(care.kind) ||
    care.slot
  )
    return "I couldn't match the form.";
  const previous = db.runs.find(
    (r) =>
      r.userId === userId &&
      r.careReceipt &&
      r.care &&
      careHash(r.care) === careHash(care) &&
      (r.scenario ?? 0) === (db.scenarios[userId] ?? 0),
  );
  if (previous)
    return (
      "I already have a receipt for this request. Reference " +
      previous.careReceipt!.ref +
      "."
    );
}

export function careChoices(page: Observation, care: CareRequest) {
  const choices: Action[] = [];
  const fields: Record<string, Action["operation"]> = {
    "Child name": "child",
    "Parent name": "parent",
    Notes: "detail",
    "Email address": "email",
    Password: "password",
  };
  for (const { ref, label, filled, type, checked } of page.controls) {
    if (
      type === "radio" &&
      !checked &&
      care.kind === "book" &&
      label === care.slot?.label
    ) {
      choices.push({ ref, operation: "click" });
    } else if (
      ["text", "email", "password", "textarea"].includes(type) &&
      !filled &&
      Object.hasOwn(fields, label)
    ) {
      if (fields[label] === "password" && type !== "password") continue;
      choices.push({ ref, operation: fields[label] });
    } else if (type === "a" && label === serviceLabel(care.kind))
      choices.push({ ref, operation: "click" });
    else if (type === "submit" && ["Sign in", "Review details"].includes(label))
      choices.push({ ref, operation: "click" });
  }
  // A duplicated named control should never receive a second copy of a field.
  if (
    choices.some(
      (a) =>
        a.operation !== "click" &&
        choices.filter((b) => b.operation === a.operation).length > 1,
    )
  )
    throw Error("I stopped because there were duplicate fields.");
  return choices;
}
const clean = (s: string) => s.trim().replace(/\s+/g, " ");
export function reviewCare(page: Observation, care: CareRequest) {
  const submit = care.kind === "book" ? "Confirm booking" : "Submit form";
  const control = page.controls[0];
  const rows = page.text.split("\n").map(clean).filter(Boolean);
  const expected = reviewLines(care).map(clean);
  const start = rows.indexOf(expected[0]);
  if (
    page.controls.length !== 1 ||
    control?.type !== "submit" ||
    control.label !== submit ||
    start < 0 ||
    expected.some(
      (line, i) =>
        rows[start + i] !== line || rows.filter((r) => r === line).length !== 1,
    ) ||
    rows.filter((r) => /\$\s*\d/.test(r)).length !== 1
  )
    throw Error(
      "I stopped because the clinic's review differed from your request.",
    );
  return {
    ref: control.ref,
    action: care.kind,
    payee: clinic,
    amountUsd: 0,
    careHash: careHash(care),
  };
}
export function approvalText(care: CareRequest) {
  const action =
    care.kind === "book"
      ? "Book " + care.slot!.label
      : "Submit “" + serviceLabel(care.kind) + "”";
  return (
    action +
    " at Bright Steps for " +
    care.child +
    "? I’ll include " +
    care.parent +
    ", " +
    care.email +
    " and the note “" +
    care.detail +
    (/[.!?]$/.test(care.detail) ? "” No fee." : "”. No fee.")
  );
}
export function confirmCare(run: Run, proof: Observation) {
  const c = run.care;
  const receipt = run.careReceipt;
  if (
    !c ||
    !receipt ||
    receipt.kind !== c.kind ||
    !receipt.ref ||
    !proof.text.includes(receipt.ref) ||
    JSON.stringify(receipt.slot) !== JSON.stringify(c.slot)
  )
    throw Error(
      "I couldn’t verify the clinic reference. Check your activity before trying again.",
    );
  return c.kind === "book"
    ? "I booked " +
        c.child +
        " at Bright Steps for " +
        c.slot!.label +
        ". Confirmation " +
        receipt.ref +
        ". No fee."
    : "I submitted “" +
        serviceLabel(c.kind) +
        "” for " +
        c.child +
        " to Bright Steps. Reference " +
        receipt.ref +
        ". No fee.";
}
