import { ingest } from "@/lib/family/record";
import mail from "@/lib/family/mail.json" with { type: "json" };
import { sendFixture } from "@/lib/adapters/primitive";
import { directory } from "@/lib/accounts";
import { read, update } from "@/lib/store";
import { flushTraces } from "@/lib/tracing";
const remote = process.argv.includes("--primitive");
for (const item of mail) {
  if (remote) await sendFixture(item);
  else {
    const notices = await ingest(item, "me", false);
    console.log(item.id, ...notices);
  }
}
// An explicit host reseed can rotate the trusted tunnel without accepting URLs from email.
if (!remote)
  update((db) => {
    const account = db.families.me?.facts.therapy;
    if (account && account.payee === directory()[0].name)
      account.portal = directory()[0].url;
  });
if (!remote)
  console.log("Current facts:", Object.keys(read().families.me?.facts || {}));
await flushTraces();
