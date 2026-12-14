import {
  looksLikeIntakeAnswers,
  parseIntakeAnswers,
} from "../artifacts/intake-answers";
import { demoIntakeFields } from "../artifacts/intake-demo";
import { fillIntakePdf } from "../artifacts/intake-pdf";
import { sendIntakePdf } from "./photon-artifact";

export type Intake = {
  blank: Uint8Array;
  fields?: Record<string, string>;
  demo?: boolean;
  busy?: boolean;
};

const demoRequest =
  /^(?:(?:can you|please) )?(?:(?:(?:use|fill (?:(?:it|this|the form)(?: out| in)?|out (?:this|the) form) (?:using|with|for)) )?(?:the )?(?:fictional )?(?:demo|sample) family|(?:fill (?:this|it)(?: out)? (?:for|with) |use )maya(?: bell)? and alex(?: bell)?)(?: please)?[.!?]*$/i;

const missing =
  /^(?:what(?:['’]s| is) (?:still )?(?:missing|blank|left)|what (?:else )?do (?:you|we|i) (?:still )?need(?: to (?:add|fill (?:in|out)))?|what(?: else)? (?:can|should) i (?:add|fill in)|what (?:information|details|fields) (?:are|is) (?:still )?(?:missing|blank|left))[?!.]*$/i;
function nextFields(fields: Record<string, string>) {
  const options: [string, number[]][] = [
    ["First name", [4]],
    ["Last name", [6]],
    ["County", [1, 2, 3]],
    ["Date of birth", [8]],
    ["Language", [19]],
    ["Address", [12]],
    ["Phone", [16]],
    ["Email", [17]],
    ["Parent", [22]],
    ["Parent phone", [24]],
    ["Submitter", [36, 37, 38, 39, 40]],
    ["Lives with", [47]],
    ["Daily supports", [48]],
    ["Support providers", [49]],
    ["Special education", [50, 51]],
    ["Work history", [58, 59]],
  ];
  const empty = options
    .filter(([, ids]) => !ids.some((id) => fields[id]))
    .slice(0, 5);
  if (!empty.length)
    return "Review both pages for any remaining details that apply to you. The GGRC office section stays blank.";
  const labels = empty.map(([key]) => key).join(", ");
  return (
    "These fields are still blank — " +
    labels +
    ". Reply with the ones that apply, like “" +
    empty[0][0] +
    ": …”. You can also edit the PDF directly."
  );
}

export function intakeReply(text: string) {
  return (
    missing.test(text.trim()) ||
    demoRequest.test(text.trim()) ||
    looksLikeIntakeAnswers(text) ||
    /^(?:(?:can you|please) )?fill (?:this|it|that|the form)(?: out| in)?(?: for me)?[.!?]*$/i.test(
      text.trim(),
    )
  );
}

const prompt =
  "I can fill this GGRC intake form. Reply “Use demo family” for a complete fictional example with Maya and Alex Bell, or give me details like “Applicant: First Last; Parent: First Last; Language: English”. I’ll send an editable copy here. Nothing goes to GGRC.";
const editHelp =
  "Reply with just the fields to change, one per line or separated by semicolons. For example, “County: San Francisco; Language: English”. I’ll leave anything else as it is.";

// Only the verified blank is ever used as a template. Form answers never
// enter a model prompt, the chat transcript, a trace, or an external form.
export async function answerIntake(
  form: Intake,
  input: string,
  parent: string,
  owner: string,
  current: () => boolean,
) {
  if (form.busy)
    return "I’m still preparing your copy. Wait for it before making another edit.";
  if (missing.test(input)) {
    if (
      form.demo &&
      Object.values(form.fields ?? {}).filter((value) => value !== "On")
        .length === 36
    )
      return "All 36 text fields are filled. I left the GGRC office fields and the other checkbox options blank.";
    return nextFields(form.fields ?? {});
  }
  const demo = demoRequest.test(input);
  if (demo && form.fields && !form.demo)
    return "Please send a fresh blank for the demo so I can keep it separate from your answers.";
  if (!demo && !looksLikeIntakeAnswers(input))
    return form.fields ? editHelp : prompt;
  const fields = demo
    ? demoIntakeFields()
    : parseIntakeAnswers(input, form.fields);
  if (!fields)
    return (
      "I couldn’t match every answer, so I left the form unchanged. " + editHelp
    );
  if (demo && form.demo) return "You already have the demo copy. " + editHelp;
  const fictional = demo || !!form.demo;
  form.busy = true;
  try {
    const pdf = await fillIntakePdf(form.blank, fields, { demo: fictional });
    try {
      const result = await sendIntakePdf(parent, owner, pdf, current);
      if (result === "unknown")
        return "I couldn’t confirm the PDF reached this chat. Please check here before trying again. Nothing went to GGRC.";
      if (result !== "accepted")
        return "I couldn’t return the PDF to this chat. Nothing went to GGRC.";
      form.fields = fields;
      form.demo = fictional;
      if (demo)
        return "Here’s the completed fictional example for Maya and Alex. I left the GGRC office section blank. Nothing was submitted.";
      if (fictional)
        return "Here’s the updated fictional example. Nothing was submitted.";
      return "Here’s your editable draft. Review it before use. You can reply with more fields for 10 minutes from upload. Nothing went to GGRC.";
    } finally {
      pdf.fill(0);
    }
  } catch {
    return "I couldn’t fit every answer on the form. Try shorter answers using plain text. I left the form unchanged.";
  } finally {
    form.busy = false;
  }
}
