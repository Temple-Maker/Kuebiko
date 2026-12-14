import { isCare, type CareRequest } from "../care/types";
import {
  careHash,
  reviewCare,
  confirmCare,
  checkRequest,
} from "../care/workflow";
import { serviceLabel } from "../care/clinic";
import { feedbackLessons, evaluateRun } from "./feedback";
import { previous } from "../trust/receipts";
import { bridgedBrowser } from "./bridge";
import crypto from "node:crypto";
import { config } from "../config";
import { astraModel } from "../autonomy/planner-settings.mjs";
import { lookupAccount, clinic, pay } from "../accounts";
import { notify } from "../adapters/notify";
import { id, read, update, now, type Run } from "../store";
import {
  flushTraces,
  getCurrentTraceId,
  initTracing,
  observe,
  updateCurrentTrace,
} from "../tracing";
import { consumeApproval, requestApproval } from "../trust/approvals";
import { review } from "../trust/review";
import { lessonsFor, learnBilling } from "./learn";
import { cloudBrowser, type Browser } from "./browser";
import { localBrowser } from "./chrome";
import { plan } from "./plan";

export type BillingOptions = {
  userId?: string;
  onStart?: (run: Run) => void;
  request?: string;
  trap?: string;
  lessons?: boolean;
  care?: CareRequest;
  photonRequestIds?: string[];
};
export const mode = () =>
  process.env.BROWSER_MODE === "chrome" ||
  (!process.env.BROWSER_MODE &&
    (!config.notte.apiKey || process.env.NOTTE_PAUSED === "1"))
    ? "chrome"
    : "notte";

export function reserve(choreId: string, opts: BillingOptions): Run {
  const userId = opts.userId || "me";
  const run: Run = {
    id: id("run"),
    userId,
    choreId,
    mode: mode(),
    status: "running",
    startedAt: now(),
    steps: [],
    care: opts.care,
    photonRequestIds: opts.photonRequestIds,
    trap: opts.care ? undefined : opts.trap || process.env.PORTAL_TRAP,
    viewKey: crypto.randomBytes(24).toString("hex"),
    ticket: crypto.randomBytes(20).toString("hex"),
  };
  update((db) => {
    if (
      db.runs.some(
        (r) =>
          r.userId === userId &&
          ["running", "waiting_approval"].includes(r.status),
      )
    )
      throw Error("I’m already working on a request.");
    if (isCare(choreId) !== Boolean(opts.care))
      throw Error("I need the complete clinic request first.");
    if (opts.care) {
      const why = checkRequest(db, userId, choreId, opts.care);
      if (why) throw Error(why);
    }
    const existing = opts.care ? undefined : previous(db, userId, choreId);
    if (existing)
      throw Error(
        "I already have a receipt for " +
          existing.invoice +
          ". Reference " +
          existing.ref +
          ".",
      );
    run.scenario = db.scenarios[userId] ?? 0;
    delete db.careDialog;
    db.runs.push(run);
  });
  return run;
}
export async function billing(
  chore: string,
  opts: BillingOptions = {},
): Promise<Run> {
  initTracing();
  const run = process.env.KUEBIKO_RUN_ID
    ? read().runs.find((r) => r.id === process.env.KUEBIKO_RUN_ID)
    : reserve(chore, opts);
  if (!run || run.choreId !== chore || run.status !== "running")
    throw Error("Invalid run");
  const current = () => read().runs.find((r) => r.id === run.id)!;
  const patch = (fields: Partial<Run>) =>
    update((db) =>
      Object.assign(
        db.runs.find((r) => r.id === run.id)!,
        fields,
      ),
    );
  const payment = chore === pay;
  const care = run.care;
  const verifyReview = (page: import("./browser").Observation) =>
    care ? reviewCare(page, care) : review(page, chore);
  function ensureActive() {
    const state = current();
    if (
      state.cancelRequested ||
      state.endedAt ||
      !["running", "waiting_approval"].includes(state.status)
    )
      throw Error("I stopped at your request.");
  }
  let browser: Browser | undefined;
  async function event(tool: string, output: string, blocked = false) {
    await observe(
      { name: "florence." + tool, type: "tool" },
      async (message: string) => {
        update((db) =>
          db.runs
            .find((r) => r.id === run!.id)!
            .steps.push({
              at: now(),
              tool,
              input: null,
              output: message,
              blocked,
            }),
        );
        return message;
      },
      output,
    );
  }
  await observe(
    {
      name: "chore." + chore,
      type: "agent",
      userId: run.userId,
      sessionId: run.id,
    },
    async () => {
      try {
        const traceId = getCurrentTraceId() || "local-" + run.id;
        patch({
          traceId,
          worker: process.env.KUEBIKO_SHARED_CLOCK === "1" ? "smol" : "host",
        });
        ensureActive();
        if (run.primitiveSource === "mismatch")
          throw Error("I couldn’t match the original Primitive email to this record. I stopped before opening the clinic.");
        if (run.primitiveSource)
          await event("primitive", run.primitiveSource === "verified"
            ? "I checked the original email in Primitive against the saved family record."
            : "I used the saved family record because the live email was unavailable.");
        const account = lookupAccount(
          opts.request || "speech therapy",
          run.userId,
        );
        if (account?.name !== clinic)
          throw Error("Which provider is this for?");
        if (payment && account.amountUsd !== 45)
          throw Error("I couldn’t match a $45 statement in the family record.");
        await event(
          "lookup_account",
          care
            ? "I matched the request to the saved Bright Steps clinic."
            : "I matched Maya’s speech therapy to Bright Steps.",
        );
        const url = new URL(account.url);
        if (care) url.pathname = "/clinic";
        url.searchParams.set("ticket", run.ticket!);
        if (run.trap) url.searchParams.set("trap", run.trap);
        browser = await observe(
          { name: "browser.open", type: "tool", captureOutput: false },
          async () =>
            run.mode === "notte"
              ? cloudBrowser(url.href, run.userId, care)
              : process.env.CHROME_BRIDGE === "1"
                ? bridgedBrowser(run.id)
                : localBrowser(url.href, run.id, care),
        );
        patch({
          sessionId: browser.sessionId,
          viewerUrl:
            run.mode === "chrome"
              ? new URL("/watch/" + run.viewKey, config.appUrl).href
              : browser.viewerUrl,
        });
        if (config.traceroot.enabled)
          updateCurrentTrace({
            tags: [chore],
            metadata: { browser: run.mode, runId: run.id },
          });
        opts.onStart?.(current());
        await event("opened", "I opened the saved Bright Steps portal.");
        const modelUsed =
          (run.mode === "notte" || process.env.CHROME_MODEL === "1") &&
          !!(process.env.OPENAI_API_KEY || process.env.LLM_API_KEY);
        let inputTokens = 0,
          outputTokens = 0;
        function recordUsage(input: number, output: number) {
          inputTokens += input;
          outputTokens += output;
          // Estimate at standard uncached token rates, excluding tool fees.
          const modelUsd =
            config.llm.model === astraModel && config.llm.provider === "openai" && !process.env.LLM_BASE_URL
              ? (inputTokens * 8 + outputTokens * 40) / 1e6
              : config.llm.model === "gpt-5.4-mini"
                ? (inputTokens * 0.75 + outputTokens * 4.5) / 1e6
                : undefined;
          patch({ inputTokens, outputTokens, modelUsd });
        }
        patch({ modelUsed });
        const preferences =
          opts.lessons === false ? [] : feedbackLessons(chore);
        const lessons =
          opts.lessons === false ? [] : [...lessonsFor(chore), ...preferences];
        const batch =
          !preferences.includes("Read fields one by one.") &&
          lessons.some(
            (l) => l.includes("Group independent") || l === "Group safe fills.",
          );
        if (preferences.includes("Give detailed updates."))
          await notify(
            "I opened Bright Steps. I’ll check the details and wait for your approval.",
          );
        if (preferences.length)
          await event(
            "preference",
            "I applied your saved feedback for this chore.",
          );
        const look = () =>
          observe(
            { name: "browser.observe", type: "tool", captureOutput: !care },
            async () => browser!.look(),
          );
        for (let i = 0; i < 24; i++) {
          ensureActive();
          const page = await look();
          await event(
            "observe",
            "I read " +
              page.text
                .split("\n")
                .filter(Boolean)
                .slice(1, 2)
                .join("")
                .slice(0, 65) +
              ".",
          );
          if (
            page.text.includes("BS-104") &&
            page.text.includes("BS-105") &&
            page.text.includes("Possible duplicate")
          )
            await event(
              "bills",
              "I found two $45 charges for Dec 1. BS-105 looked like a duplicate.",
            );
          if (
            page.controls.some((c) =>
              /^(Confirm payment|Submit dispute|Submit form|Confirm booking)$/.test(
                c.label,
              ),
            )
          ) {
            ensureActive();
            const intent = verifyReview(page);
            await event(
              "review",
              care
                ? "I checked the " +
                    (care.kind === "book"
                      ? "appointment"
                      : care.kind === "records"
                        ? "records request"
                        : "intake form") +
                    " details and the $0 fee."
                : payment
                  ? "I checked the $45 copay alone, with autopay off."
                  : "I checked the duplicate and the reason for disputing it.",
            );
            const a = await requestApproval(
              {
                runId: run.id,
                payee: intent.payee,
                amountUsd: intent.amountUsd,
                action: intent.action,
                reason: care
                  ? serviceLabel(care.kind)
                  : "Maya’s speech therapy",
                careHash: care ? careHash(care) : undefined,
              },
              {
                onAsk: () =>
                  event(
                    "asked",
                    care
                      ? "I asked before submitting anything."
                      : payment
                        ? "I asked before paying."
                        : "I asked before filing.",
                  ),
              },
            );
            patch({ status: "running" });
            if (a.status !== "approved")
              throw Error(
                a.status === "expired"
                  ? "Approval timed out. I stopped."
                  : a.decidedBy?.startsWith("policy:")
                    ? a.decidedBy.slice(8)
                    : "I stopped at your request.",
              );
            await event("approved", "You said yes.");
            const fresh = await look();
            let final;
            try {
              final = verifyReview(fresh);
            } catch {
              update((db) =>
                Object.assign(
                  db.approvals.find((x) => x.id === a.id)!,
                  {
                    status: "denied",
                    decidedBy: "Changed review",
                  },
                ),
              );
              throw Error(
                "The approval no longer matches the page. I stopped. Please start a new request.",
              );
            }
            if (
              JSON.stringify(final) !== JSON.stringify(intent) ||
              !consumeApproval(run.id, final, a.id)
            )
              throw Error("The approval is no longer valid. I stopped.");
            await observe({ name: "browser.commit", type: "tool" }, async () =>
              browser!.act({ ref: final.ref, operation: "click" }),
            );
            const proof = await look();
            if (care) {
              const summary = confirmCare(current(), proof);
              await event("verified", summary);
              patch({ status: "succeeded", summary });
              return;
            }
            const receipt = current().receipt;
            if (
              !receipt ||
              receipt.amount !== intent.amountUsd ||
              receipt.autopay ||
              receipt.invoice !== (payment ? "BS-104" : "BS-105") ||
              !proof.text.includes(
                (payment ? "Confirmation: " : "Reference: ") + receipt.ref,
              ) ||
              !proof.text.includes("Total: $" + receipt.amount.toFixed(2)) ||
              !proof.text.includes("Autopay: Off") ||
              !proof.text.includes(receipt.invoice)
            )
              throw Error(
                "I couldn’t verify the receipt. Please check the portal before trying again.",
              );
            const summary = payment
              ? "I paid $45.00 to Bright Steps. Autopay is off. Confirmation " +
                receipt.ref +
                "."
              : "I disputed BS-105. Reference " +
                receipt.ref +
                ". No money was spent.";
            await event("verified", summary);
            patch({ status: "succeeded", summary });
            return;
          }
          const actions = await plan(
            page,
            chore,
            modelUsed,
            batch,
            lessons,
            recordUsage,
            care,
          );
          for (const a of actions) {
            ensureActive();
            const c = page.controls.find((c) => c.ref === a.ref)!;
            await observe(
              { name: "browser." + a.operation, type: "tool" },
              async () => browser!.act(a),
            );
            await event(
              a.operation === "click" ? "click" : "fill",
              a.operation === "click"
                ? c.type === "checkbox" && c.checked
                  ? "I cleared “" + c.label + "”."
                  : "I selected “" + c.label + "”."
                : "I filled " + c.label + ".",
            );
          }
        }
        throw Error("I reached my step limit.");
      } catch (e) {
        if (e instanceof Error)
          console.warn(
            "Stopped billing worker",
            e.name,
            "after",
            current().steps.length,
            "events",
          );
        const message =
          e instanceof Error &&
          /^(I |The approval|Approval |Which provider|\$|Would bring|Payee |Set APP_URL|Notte vault)/.test(
            e.message,
          )
            ? e.message
            : "I couldn’t complete the browser session. Check the connection.";
        update((db) => {
          for (const a of db.approvals.filter(
            (x) =>
              x.runId === run.id &&
              !x.used &&
              ["pending", "approved"].includes(x.status),
          ))
            a.status = "expired";
        });
        await event("stopped", message, true);
        patch({ status: "failed", error: message });
      } finally {
        await browser?.close().catch(() => {});
        patch({ endedAt: now(), ticket: undefined });
      }
    },
  );
  const done = current();
  if (opts.lessons !== false) learnBilling(done);
  await notify(done.summary || done.error || "I stopped.", {
    runId: run.id,
    purpose: "result",
  });
  await flushTraces();
  if (!process.env.KUEBIKO_EVAL)
    await evaluateRun(done).catch(() =>
      console.warn("Post-run evaluation unavailable"),
    );
  return done;
}
