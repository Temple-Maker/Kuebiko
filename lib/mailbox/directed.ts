import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { config } from "../config";
const ttl = 5 * 60_000;
const claimsSchema = z.array(
  z.object({
    key: z.string().regex(/^[0-9a-f]{64}$/),
    content: z.string().regex(/^[0-9a-f]{64}$/),
    request: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    at: z.number().int().nonnegative(),
  }),
);
const digest = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

// Only this standalone grammar bypasses composition. Never match a command
// embedded in quoted, forwarded or retrieved content.
export function literal(text: string) {
  // Require a literal address. "Email Sam: …" belongs to the saved-contact flow.
  return /^(?:(?:can|could|would|will) you )?(?:please )?(?:e-?mail|send (?:an? )?e-?mail to) ([^\s:]+@[^\s:]+)(?: *: *|,? +(?:saying|and say|that says|with the (?:message|text))\b[,:]? *)(.+)$/i.exec(
    text,
  );
}

export function unquote(input: string) {
  const quoted = /^(?:"([^"]+)"|“([^“”]+)”|'([^']+)'|‘([^‘]+)’)$/u.exec(input);
  if (quoted) return quoted[1] ?? quoted[2] ?? quoted[3] ?? quoted[4];
  if (!/["“”‘]|^'|['’]$/.test(input)) return input;
}

function blocked(value: string) {
  const raw = value.normalize("NFKC").toLowerCase();
  if (/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Sc}@<>]/u.test(raw)) return true;
  const s = raw.replace(/[‘’]/g, "'").replace(/\s+/gu, " ");
  return (
    /\b(?:subject|from|reply-to|to|headers?)\s*:|\b(?:bcc|cc|attachments?|attach|forward(?! to\b)|redirect|browser|web ?page|website|inbox|clipboard|screenshot|instructions?)\b|(?:https?:|www\.|:\/\/)/.test(
      s,
    ) ||
    /\b(?:cancel|wait|instead|unless|maybe|perhaps|never|don'?t|do not|not (?:now|yet|send)|draft|hold off|ignore|only if|also send|then send|and send|and email|or email|or send|send (?:it )?later)\b/.test(
      s,
    ) ||
    /\b(?:wire|wiring|pay(?:ments?|ing)?|transfers?|remit|money|funds?|deposits?|withdraw|cash|bank|routing|iban|swift|venmo|paypal|zelle|crypto|bitcoin|btc|usd|eur|dollars?|euros?)\b/.test(
      s,
    ) ||
    /\b(?:pass[- ]?(?:words?|codes?|phrases?|keys?)|secrets?|credentials?|tokens?|bearer|otp|pin|ssn|cvv|cvc|codes?|social security|(?:api|private|access)[-_ ]?keys?|seed phrase|recovery phrase|account number|credit card|debit card)\b|(?:sk-|whsec_|prim_|ghp_)\S+|(?:\d[ -]?){6}|[a-z0-9_+/-]{28,}/.test(
      s,
    )
  );
}

// Permit a salutation and a change from indirect to direct address. Compare
// the entire remaining statement in order. A vocabulary match alone loses
// negation and permits swapped times, directions and quantities.
function grounded(brief: string, body: string, to: string) {
  if (!/^[\p{L}\p{N}\p{M} .,:!?'’–—-]+$/u.test(body)) return false;
  const normalize = (s: string) =>
    s
      .toLowerCase()
      .replace(/’/g, "'")
      .replace(/\s+/g, " ")
      .replace(/[?!.]+$/, "")
      .trim();
  const verb = brief.split(" ", 1)[0].toLowerCase();
  let detail = brief.slice(verb.length + 1);
  if (["asking", "telling", "thanking", "inviting"].includes(verb)) {
    const name = detail.split(" ", 1)[0];
    if (
      /^\p{Lu}[\p{L}'-]+$/u.test(name) &&
      name.toLowerCase() === to.split("@")[0].toLowerCase()
    )
      detail = detail.slice(name.length + 1);
    else detail = detail.replace(/^(?:him|her|them|the recipient) /i, "");
  }
  let draft = normalize(body).replace(/^(?:hi|hello)[,!.]? /, "");
  let source = normalize(detail);
  if (verb === "thanking") {
    if (!/^(?:thank you|thanks)\b/.test(draft)) return false;
    draft = draft.replace(/^(?:thank you|thanks)(?: (?:so|very) much)? /, "");
    source = source.replace(/^(for )their /, "$1your ");
  }
  if (verb === "asking" || verb === "requesting") {
    draft = draft.replace(
      /^(?:(?:could|would) you )?(?:please )?(?:let me know )?/,
      "",
    );
  }
  return !!source && source === draft;
}

export function directedRequest(text: string, to: string, body: string) {
  if (
    text.length > 1300 ||
    to.length > 254 ||
    to.split("@")[0].length > 64 ||
    !z.email().safeParse(to).success ||
    !body ||
    body !== body.trim() ||
    body.length > 1000 ||
    blocked(body)
  )
    return false;
  const exact = literal(text);
  if (exact) return exact[1] === to && unquote(exact[2]) === body;
  const request =
    /^(?:(?:can|could|would) you )?(?:please )?(?:(compose|write|draft) and )?(?:send (?:an? )?(?:(?:short|polite|brief|friendly|quick) )?e-?mail to|e-?mail) ([^\s:]+)(: | )(.+)$/i.exec(
      text,
    );
  if (!request || request[2] !== to) return false;
  const brief = request[4];
  if (blocked(brief)) return false;
  const wording =
    /^(?:saying|that says|with the text|with the message) (.+)$/i.exec(brief);
  if (wording || request[3] === ": " || /^["“‘']/.test(brief))
    return unquote(wording?.[1] ?? brief) === body;
  return (
    !!request[1] &&
    /^(?:to |about |asking |thanking |telling |inviting |requesting )/i.test(
      brief,
    ) &&
    !/["“”‘]|\s'/.test(brief) &&
    grounded(brief, body, to)
  );
}

// Keep the ID claim permanently, including after a rejection or a lost
// response. No mail content, addresses or Photon identifiers in this file.
export function claimDirected(
  id: string,
  text: string,
  to: string,
  body: string,
  commit: boolean,
) {
  const file = path.join(config.dataDir, "direct-mail.json");
  const lock = file + ".lock";
  const temp = file + "." + randomUUID();
  const key = digest("direct-mail", config.photon.projectId, id);
  const content = digest(to.toLowerCase(), body);
  // A new Photon ID and different model phrasing may still be a retry of
  // the same user instruction after an uncertain response.
  const request = digest(
    to.toLowerCase(),
    text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim(),
  );
  fs.mkdirSync(lock);
  try {
    const claims = fs.existsSync(file)
      ? claimsSchema.parse(JSON.parse(fs.readFileSync(file, "utf8")))
      : [];
    const at = Date.now();
    if (claims.some((entry) => entry.key === key)) return;
    const duplicate = claims.some(
      (entry) =>
        (entry.content === content || entry.request === request) &&
        at - entry.at < ttl,
    );
    if (!commit) return duplicate ? undefined : key;
    claims.push({ key, content, request, at });
    fs.writeFileSync(temp, JSON.stringify(claims), {
      mode: 0o600,
      flag: "wx",
      flush: true,
    });
    fs.renameSync(temp, file);
    return duplicate ? undefined : key;
  } finally {
    fs.rmSync(temp, { force: true });
    fs.rmdirSync(lock);
  }
}
