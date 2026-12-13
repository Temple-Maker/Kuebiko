// Fan-out for agent updates: Photon (primary), email (Primitive), and the terminal.
import { sendPhoton } from "./photon";
import { sendEmail } from "./primitive";

export async function notify(text: string): Promise<void> {
  await Promise.allSettled([sendPhoton(text), sendEmail(text.split(/[.:?\n]/)[0].slice(0, 80), text)]);
}
