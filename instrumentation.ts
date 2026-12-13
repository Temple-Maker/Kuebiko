export async function register() {
  // Keep the file store, host timer and Photon SDK out of the Edge bundle.
  if (
    process.env.NEXT_RUNTIME === "nodejs" &&
    process.env.NEXT_PHASE !== "phase-production-build" &&
    process.env.NEXT_PRIVATE_BUILD_WORKER !== "1" &&
    (process.env.KUEBIKO_REMINDERS === "1" || process.env.KUEBIKO_RICH_MESSAGES==="1" || process.env.KUEBIKO_WEB_TASKS==="1")
  ) {
    const { startReminderTimer } = await import("./lib/personal/timer");
    startReminderTimer();
    if(process.env.KUEBIKO_RICH_MESSAGES!=="1"&&process.env.KUEBIKO_WEB_TASKS!=="1")return;
    const { startInboxChecks } = await import("./lib/adapters/inbox-checks");
    startInboxChecks();
  }
}
