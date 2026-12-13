// Offline correlation only. The webhook route verified the signature before
// storing the email. We never keep the signed raw bytes or need a provider key.
import {createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { mailbox } from "../lib/mailbox/state";
import type { Message } from "../lib/store";

function verify(dir: string) {
  const load = (name: string) =>
    JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  const { draft, last, inbox }: ReturnType<typeof mailbox> =
    load("mailbox.json");
  if (draft) return "unconfirmed_draft";
  if (!last) return "no_submission";
  if (last.mode !== "primitive") return "local_only";
  if (
    !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(last.id) ||
    !/^[^@\s]+@[a-z0-9-]+\.primitive\.email$/i.test(last.address) ||
    !Array.isArray(inbox)
  )
    return "invalid_state";
  if (last.status === "failed") return "submission_failed";
  if (!["accepted", "delivered", "sending", "unknown"].includes(last.status))
    return "invalid_state";

  // The draft is consumed at dispatch. Use the text actually shown in chat,
  // never an incoming message that happens to quote the same subject.
  const subject = "Test note " + last.id.slice(0, 8);
  const header = "Primitive · To " + last.address + " · " + subject;
  const { messages }: { messages: Message[] } = load("db.json");
  const previews = messages.filter(
    (m) =>
      m.direction === "out" &&
      (m.channel === "photon" || m.channel === "console") &&
      !m.failed &&
      m.text.startsWith(header + "\n"),
  );
  if (previews.length !== 1) return "ambiguous_or_missing_preview";
  const preview = previews[0];
  const body = /^“(.+)”$/.exec(preview.text.split("\n")[1])?.[1];
  if (!body) return "invalid_state";
  const confirmed = messages
    .slice(messages.indexOf(preview) + 1)
    .some(
      (m) =>
        m.direction === "in" &&
        m.channel === preview.channel &&
        (last.approvalDigest
          ? m.channel==="photon" && !!m.photonOrigin && !!preview.providerId &&
            (!m.reactionTo||m.reactionTo===preview.providerId) &&
            createHash("sha256").update(m.id).digest("hex")===last.approvalDigest
          : m.text === "send email"),
    );
  if (!confirmed) return "missing_confirmation";

  const matches = inbox.filter(
    (m) =>
      m.mode === "primitive" &&
      m.address === last.address &&
      m.subject === subject,
  );
  if (!matches.length) return "awaiting_inbound";
  if (matches.length !== 1) return "ambiguous_inbound";
  const [mail] = matches;
  if (!mail.id || mail.from !== last.address || mail.body !== body)
    return "inbound_mismatch";
  return "matched";
}

try {
  const status = process.env.DATA_DIR
    ? verify(process.env.DATA_DIR)
    : "missing_data_dir";
  console.log(JSON.stringify({ status }));
  process.exitCode = status === "matched" ? 0 : 1;
} catch {
  // JSON parse and filesystem errors can contain private values or paths.
  console.log(JSON.stringify({ status: "unreadable_state" }));
  process.exitCode = 1;
}
