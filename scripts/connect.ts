// Headless "connect a site": prints the live-view URL, you log in from any device, press Enter to save.
//   npm run connect -- pay-electric-bill
import readline from "node:readline/promises";
import { ensureProfile, startLoginSession, stopSession } from "@/lib/notte";
import { getChore } from "@/lib/agent/chores";

const chore = getChore(process.argv[2] ?? "pay-electric-bill");
const profileId = await ensureProfile();
const { sessionId, viewerUrl } = await startLoginSession(profileId, chore.loginUrl);
console.log(`profile ${profileId}\nOpen this and log in (phone works):\n${viewerUrl}\n`);
const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
await rl.question("Press Enter when you're logged in... ");
rl.close();
await stopSession(sessionId); // persist=true: cookies + localStorage are saved to the profile now
console.log("Saved. Run: npm run chore -- " + chore.id);
