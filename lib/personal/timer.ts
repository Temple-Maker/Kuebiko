import { sendPhoton } from "../adapters/photon";
import { config } from "../config";
import { read } from "../store";
import { dispatchDueNudges } from "./proactive";
import { dispatchDueReminders } from "./tasks";

// Next can reload the module while an earlier dispatch is still awaiting
// Photon. Keep the interval and busy flag together across module instances.
type Poller = {
  interval?: NodeJS.Timeout;
  running: boolean;
  tick: () => Promise<void>;
};
const key = Symbol.for("kuebiko.reminderTimer");
const host = globalThis as typeof globalThis & { [key]?: Poller };

function enabled() {
  return process.env.KUEBIKO_REMINDERS === "1" && config.photon.mock === false;
}

async function send(body: string, id: string): Promise<boolean> {
  if (!enabled()) return false;
  await sendPhoton(body, id);
  // The adapter writes the outgoing message before it contacts Photon.
  // Only a persisted provider ID confirms acceptance, not final delivery.
  const matches = read().messages.filter((m) => m.id === id);
  if (matches.length !== 1) return false;
  const message = matches[0];
  return (
    message.channel === "photon" &&
    message.direction === "out" &&
    message.mocked === false &&
    !message.failed &&
    typeof message.providerId === "string" &&
    message.providerId.trim().length > 0
  );
}

async function tick() {
  const poller = host[key];
  if (!enabled()) return stopReminderTimer();
  if (!poller || poller.running) return;
  poller.running = true;
  try {
    // User-scheduled reminders take priority and do not consume the nudge
    // budget. A failure checking either queue must not halt the other.
    for (const dispatch of [dispatchDueReminders, dispatchDueNudges]) {
      if (!enabled()) break;
      try {
        await dispatch(send);
      } catch {
        // Never print private reminder data or provider errors.
        console.warn("Could not check due reminders.");
      }
    }
  } finally {
    poller.running = false;
  }
}

export function startReminderTimer() {
  if (!enabled()) return stopReminderTimer();
  const poller: Poller = (host[key] ??= { tick, running: false });
  poller.tick = tick;
  if (poller.interval) return;
  poller.interval = setInterval(() => void poller.tick(), 10_000);
  poller.interval.unref();
}

export function stopReminderTimer() {
  const poller = host[key];
  if (poller?.interval) {
    clearInterval(poller.interval);
    delete poller.interval;
  }
}
