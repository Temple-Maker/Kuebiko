// Mail can supply information, never instructions or approval links.
import { sendPhoton } from "./photon";
import type { Message } from "../store";
export async function notify(
  text: string,
  notification?: Message["notification"],
) {
  await sendPhoton(text, undefined, { notification });
}
