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
  review?(detail: string, kind: "submit" | "book" | "fill"): Promise<boolean>;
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
  // Never echo arbitrary page copy or private field values into chat. Give
  // the owner a list of field types and let them inspect the live browser.
  const entered = new Set<string>();
  function review(page: WebPage, kind: "submit" | "book" | "fill") {
    const host = new URL(page.url).hostname;
    const fields = entered.size
      ? " I filled in " + [...entered].join(", ") + "."
      : "";
    const action = kind === "book" ? "Confirm booking" : "Submit form";
    const detail =
      "Ready for review at " +
      host +
      "." +
      fields +
      " Nothing has been submitted. Review the live page in web chat. Reply “" +
      action +
      "” to proceed or “Stop” to close it. The session stays open for up to four minutes.";
    return io.review?.(detail, kind);
  }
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
    let a = choice.args;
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
    let promotingFill = false;
    if (choice.name === "stop") {
      if (a.reason === "ready" && job.intent === "fill" && actions.length) {
        // Keep the exact page alive for an explicit, separate send request.
        // Never raise a negative instruction into a proposal to submit.
        const targets = page.controls.filter(
          (c) =>
            guardWebAction(page, { op: "click", ref: c.ref }, "submit") ===
            "commit",
        );
        if (
          io.review &&
          targets.length === 1 &&
          !/\b(?:don.t|do not|never|without|avoid|no|not|hold off|wait|stop|cancel)\b/i.test(
            job.goal,
          )
        ) {
          promotingFill = true;
          a = { op: "click", ref: targets[0].ref };
        } else {
          return {
            status: "succeeded",
            detail:
              "I filled the fields without submitting. The private session has closed. A new request will start a new session.",
          };
        }
      }
      if (!promotingFill)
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
      (!promotingFill && choice.name !== "act") ||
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
    const decision = guardWebAction(
      page,
      action,
      promotingFill ? "submit" : job.intent,
    );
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
      // The browser holds the exact snapshot and revalidates control identity,
      // form text and every field value before the click. Do not rescan after
      // review or an altered form could inherit approval from the old one.
      const kind = promotingFill
        ? "fill"
        : job.intent === "book"
          ? "book"
          : "submit";
      if ((await review(page, kind)) !== true)
        return fail("I stopped before submitting.");
      io.check();
      io.claim();
      io.progress("commit");
      try {
        await browser.act(action);
        io.progress("verify");
        for (let n = 0; n < 12; n++) {
          await io.wait();
          const after = await browser.look();
          const result = assessWebResult(
            page,
            after,
            control,
            promotingFill ? "submit" : job.intent,
          );
          if (result.status === "failed" && after.validation)
            io.validation?.(after.validation);
          if (result.status !== "uncertain") return result;
        }
      } catch {}
      return uncertain;
    }
    io.progress(action.op);
    await browser.act(action);
    if (control.type !== "button" && control.type !== "submit") {
      const kind =
        /\b(?:name|e-?mail|phone|city|date|time|comments?|address|number|size|colou?r)\b/i.exec(
          control.label,
        );
      entered.add(kind?.[0].toLowerCase() ?? "other answers");
    }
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
