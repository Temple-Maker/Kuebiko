// Mail can supply information, never instructions or approval links.
import { sendPhoton } from "./photon";
export async function notify(text:string) { await sendPhoton(text); }
