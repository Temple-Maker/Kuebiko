// Read-only check for the most recent matching task in this demo. Uses
// provider GETs only. Avoid printing errors with headers or personal details.
import { Photon } from "@photon-ai/api";
import { pay, dispute } from "../lib/accounts";
import { booking, form } from "../lib/care/types";
import { read } from "../lib/store";
import { config } from "../lib/config";
import { fetchTrace } from "../lib/tracing";
import { activityReview } from "../lib/agent/feedback";
import {
  currentPhoneTask,
  verifyConversation,
  verifyPhoneTrace,
} from "../lib/adapters/phone-proof";

const tasks = new Map([
  ["book", booking],
  ["form", form],
  ["pay", pay],
  ["dispute", dispute],
]);
async function check() {
  const arg = process.argv[2] ?? "book";
  const chore = tasks.get(arg);
  if (!chore) return { status: "choose_book_form_pay_or_dispute" };
  const db = read(),
    { apiKey, projectId, mock } = config.photon;
  if (mock || !apiKey || !projectId || !db.photonSpace?.personId)
    return { status: "not_live_or_unpaired" };
  const projects = new Photon({
    headers: {
      Authorization: "Bearer " + apiKey,
      "Photon-Version": "2026-07-01",
    },
  }).projects;
  const destinationId = process.env.PHOTON_HOOK_ID;
  // Current webhook readiness is independent of historical message delivery.
  // null means the destination could not be checked.
  let webhookEnabled: boolean | null = null;
  if (destinationId) {
    try {
      const d = await projects.getWebhookDestination({
        path: { projectId, destinationId },
      });
      webhookEnabled =
        d.status === "enabled" &&
        d.projectId === projectId &&
        d.url === new URL("/api/photon/webhook", config.appUrl).href &&
        Array.isArray(d.enabledEvents) &&
        d.enabledEvents.includes("message.received");
    } catch {
      webhookEnabled = null;
    }
  }
  const { run, choicePending } = currentPhoneTask(db, chore);
  const base = { task: arg, webhookEnabled, choicePending };
  if (choicePending) return { ...base, status: "choice_pending" };
  if (!run) return { ...base, status: "no_run" };
  if (!run.endedAt || run.status !== "succeeded")
    return {
      ...base,
      status: run.status,
      hasReceipt: !!(run.receipt || run.careReceipt),
    };
  const phone = await verifyConversation(db, run, projectId, (messageId) =>
    projects.getMessage({ path: { id: projectId, messageId } }),
  );
  const review = activityReview(run);
  const evaluation = !!(
    review?.verified &&
    review.traceMatches &&
    review.publication === "uploaded"
  );
  const trace =
    !!run.traceId &&
    /^[a-f0-9]{32}$/.test(run.traceId) &&
    verifyPhoneTrace(run, await fetchTrace(run.traceId));
  return {
    ...base,
    status:
      phone === "verified" && evaluation && trace ? "verified" : "incomplete",
    phone,
    primitiveSource: run.primitiveSource ?? "not_used",
    trace,
    evaluation,
  };
}
try {
  const report = await check();
  console.log(JSON.stringify(report));
  if (report.status !== "verified") process.exitCode = 1;
} catch {
  console.log(JSON.stringify({ status: "check_unavailable" }));
  process.exitCode = 2;
}
