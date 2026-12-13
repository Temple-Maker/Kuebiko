import type { openWeb, WebAction, WebControl, WebPage } from "./browser";
import { guardWebAction } from "./guard";
import { pauseReason, publicPhone, phoneQuestion } from "./preflight";
import { assessWebResult } from "./result";
import type { Job } from "./state";

type Outcome = { status: "failed" | "uncertain" | "succeeded"; detail: string };
type Contact = Partial<Record<"name" | "email" | "phone", string>>;
export type Decision = {
  name: string;
  args: Record<string, string>;
  inputTokens: number;
  outputTokens: number;
};
export type OperatorIO = {
  offer?: (phone: { host: string; number: string }) => void;
  validation?: (issue: NonNullable<WebPage["validation"]>) => void;
  check(): void;
  claim(): void;
  decide(input: unknown): Promise<Decision>;
  ask(question: string): Promise<string>;
  contact?: Contact;
  progress(
    action:
      | "read"
      | "fill"
      | "click"
      | "select"
      | "commit"
      | "verify"
      | "ask"
      | "blocked",
  ): void;
  wait(): Promise<void>;
};
type Browser = Pick<Awaited<ReturnType<typeof openWeb>>, "look" | "act">;

const unsafeText =
  /https?:|www\.|@|\b(?:card|password|passcode|login|one.time code|verification code|credit|social security|payment|sign in|secret|send money|account number|click here)\b|(?:\d[ .-]*){9,}/i;
const fail = (detail: string): Outcome => ({ status: "failed", detail });
const refused =
  "I stopped because I couldn’t verify that action was safe and part of your request. I didn’t submit.";
const uncertain: Outcome = {
  status: "uncertain",
  detail: "I couldn’t verify the result. Check the site before trying again.",
};

function authorized(value: string, sources: string[]) {
  if (!value.trim()) return false;
  const literal = value.toLowerCase();
  return sources.some((s) => {
    const t = s.toLowerCase();
    const i = t.indexOf(literal);
    return (
      i !== -1 &&
      !/[\p{L}\d]/u.test(t[i - 1] || "") &&
      !/[\p{L}\d]/u.test(t[i + literal.length] || "")
    );
  });
}

// The guest can request a token for a supported control. Only this host
// substitutes a saved value, and only on an explicitly trusted destination.
function fieldValue(
  c: WebControl,
  v: string,
  sources: string[],
  contact: Contact,
) {
  if (
    v === "@name" &&
    /^(?:your |patient |full |your full |contact )?name\b/i.test(c.label)
  )
    return contact.name;
  if (v === "@email" && (c.type === "email" || /\be-?mail\b/i.test(c.label)))
    return contact.email;
  if (
    v === "@phone" &&
    (c.type === "tel" ||
      /\b(?:phone|telephone|mobile|callback number)\b/i.test(c.label))
  )
    return contact.phone;
  if (
    v === "@callback" &&
    /comment|message|reason|note/i.test(c.label) &&
    /\b(?:call me|call back|callback)\b/i.test(sources[0])
  )
    return "Please call me to arrange an appointment.";
  return authorized(v, sources) ? v : undefined;
}

function cleanPage(page: WebPage, contact: Contact) {
  const scrub = (s: string) =>
    Object.values(contact)
      .reduce((t, v) => (v ? t.replaceAll(v, "[private]") : t), s)
      .replace(/https?:\/\/\S+/gi, "[link]")
      .replace(/[\w.+-]+@[a-z0-9.-]+/gi, "[email]");
  return {
    title: scrub(page.title).slice(0, 200),
    text: scrub(page.text).slice(0, 4500),
    controls: page.controls
      .filter((c) => !c.href)
      .slice(0, 75)
      .map((c) => ({
        ref: c.filled || c.checked ? undefined : c.ref,
        type: c.type,
        label: scrub(c.label).slice(0, 200),
        filled: c.filled,
        checked: c.checked,
        options: c.options?.slice(0, 35).map((s) => scrub(s).slice(0, 100)),
        required: c.required,
        form: c.formId,
      })),
  };
}

export async function operate(
  job: Job,
  browser: Browser,
  io: OperatorIO,
): Promise<Outcome> {
  const goal = job.goal.replace(/https?:\/\/\S+/gi, "").trim();
  const contact = job.useContact ? (io.contact ?? {}) : {};
  const answers: { question: string; answer: string }[] = [];
  const actions: { op: string; label: string }[] = [];
  const seen = new Set<string>();
  let page: WebPage;
  for (let step = 0; step < 15; step++) {
    io.check();
    page = await browser.look();
    const pause = pauseReason(page);
    if (pause) {
      const phone = pause === phoneQuestion ? publicPhone(page) : undefined;
      if (phone) io.offer?.(phone);
      return fail(pause);
    }
    io.progress("read");
    const choice = await io.decide({
      goal,
      intent: job.intent,
      answers,
      actions,
      available: [
        ...Object.keys(contact)
          .filter((k) => contact[k as keyof Contact])
          .map((k) => "@" + k),
        ...(/\b(?:call me|call back|callback)\b/i.test(goal)
          ? ["@callback"]
          : []),
      ],
      page: cleanPage(page, contact),
    });
    io.check();
    const a = choice.args;
    if (choice.name === "read" && job.intent === "read") {
      if (
        !a.answer?.trim() ||
        unsafeText.test(a.answer) ||
        /\b(?:booked|submitted|sent|confirmed|ordered|paid|reserved)\b/i.test(
          a.answer,
        )
      )
        return fail(
          "I couldn't verify a clear answer on the page. I didn't take any action.",
        );
      return {
        status: "succeeded",
        detail: "From the page · " + a.answer.trim().slice(0, 650),
      };
    }
    if (choice.name === "stop") {
      if (a.reason === "ready" && job.intent === "fill" && actions.length)
        return {
          status: "succeeded",
          detail:
            "I filled the fields in a private session without submitting. The session has closed. Ask me to submit if you want me to send the form.",
        };
      return fail(
        a.reason === "login"
          ? "This page needs your own sign-in. I didn’t submit anything."
          : "I couldn’t complete this on the public page. I didn’t submit anything.",
      );
    }
    if (choice.name === "ask" && job.intent !== "read") {
      const q = a.question?.trim();
      if (
        !q ||
        unsafeText.test(q) ||
        q.length > 260 ||
        answers.length >= 4 ||
        answers.some((x) => x.question === q)
      )
        return fail(refused);
      io.progress("ask");
      const answer = await io.ask(q);
      answers.push({ question: q, answer });
      continue;
    }
    if (
      choice.name !== "act" ||
      !["click", "fill", "select"].includes(a.op) ||
      job.intent === "read"
    )
      return fail(refused);
    const control = page.controls.find((c) => c.ref === a.ref);
    if (!control) return fail(refused);
    const sources = [goal, ...answers.map((x) => x.answer)];
    const action: WebAction = { op: a.op as WebAction["op"], ref: a.ref };
    if (action.op !== "click" && typeof a.value !== "string")
      return fail(refused);
    if (action.op !== "click")
      action.value = fieldValue(control, a.value, sources, contact);
    if (
      action.op === "click" &&
      ["radio", "checkbox"].includes(control.type) &&
      !authorized(control.label.split(" — ").at(-1)!, sources)
    )
      return fail(refused);
    const decision = guardWebAction(page, action, job.intent);
    if (decision === "blocked") {
      io.progress("blocked");
      return fail(refused);
    }
    const key = JSON.stringify([
      page.url,
      control.formId,
      control.label,
      action.op,
      action.value,
    ]);
    if (seen.has(key))
      return fail(
        "That step didn’t advance the form. I stopped without submitting.",
      );
    seen.add(key);
    io.check();
    if (decision === "commit") {
      io.claim();
      io.progress("commit");
      try {
        await browser.act(action);
        io.progress("verify");
        for (let n = 0; n < 12; n++) {
          await io.wait();
          const after = await browser.look();
          const result = assessWebResult(page, after, control, job.intent);
          if (result.status === "failed" && after.validation)
            io.validation?.(after.validation);
          if (result.status !== "uncertain") return result;
        }
      } catch {}
      return uncertain;
    }
    io.progress(action.op);
    await browser.act(action);
    actions.push({
      op: action.op,
      label:
        cleanPage(page, contact)
          .controls.find((c) => c.ref === control.ref)
          ?.label.slice(0, 120) ?? "field",
    });
  }
  return fail("I reached the step limit. I stopped without submitting.");
}
