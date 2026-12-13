import { createHash, randomBytes } from "node:crypto";
import type { NextRequest } from "next/server";
import { clinic } from "@/lib/accounts";
import { availableSlots, reviewLines, serviceLabel } from "@/lib/care/clinic";
import {
  booking,
  form,
  type CareRequest,
  type VisitSlot,
} from "@/lib/care/types";
import { careHash, checkRequest } from "@/lib/care/workflow";
import { demo } from "@/lib/portal/fixture";
import { read, update, type DB, type Run } from "@/lib/store";

export const dynamic = "force-dynamic";
const lifetime = 20 * 60;
const cookie = "bs_clinic";
const ticketFormat = /^[a-f0-9]{40}$/;
const kinds = ["intake", "records", "book"] as const;
const digest = (...parts: unknown[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex");

function active(
  db: DB,
  ticket: string,
  now: Date,
): (Run & { care: CareRequest }) | undefined {
  const run = db.runs.find((r) => r.ticket === ticket);
  if (!run?.care || !kinds.includes(run.care.kind)) return;
  const age = now.getTime() - Date.parse(run.startedAt);
  if (
    run.userId === "me" &&
    (run.scenario ?? 0) === (db.scenarios.me ?? 0) &&
    run.choreId === (run.care.kind === "book" ? booking : form) &&
    run.status === "running" &&
    !run.endedAt &&
    !run.cancelRequested &&
    !run.careReceipt &&
    !run.receipt &&
    age >= 0 &&
    age < lifetime * 1000
  )
    return run as Run & { care: CareRequest };
}

function exact(data: FormData, fields: Record<string, string>) {
  return (
    Array.from(data.keys()).length === Object.keys(fields).length &&
    Object.entries(fields).every(([name, value]) => data.get(name) === value)
  );
}

function withCookie(req: NextRequest, response: Response, value: string) {
  const secure =
    req.nextUrl.protocol === "https:" ||
    req.headers.get("x-forwarded-proto") === "https";
  response.headers.set(
    "Set-Cookie",
    `${cookie}=${value}; HttpOnly; SameSite=Lax; Path=/clinic; Max-Age=${value ? lifetime : 0}${secure ? "; Secure" : ""}`,
  );
  return response;
}

// The bearer ticket can be exchanged only once. Save digests in the existing
// run so all server processes agree, without a separate session store.
function signIn(ticket: string) {
  if (!ticketFormat.test(ticket)) return;
  return update((db) => {
    const run = active(db, ticket, new Date());
    if (!run) return;
    const session = randomBytes(32).toString("hex");
    run.ticket = "clinic:" + digest(session);
    return session;
  });
}

function reviewProof(run: Run, hash: string) {
  return digest(run.id, run.startedAt, run.scenario, hash);
}

function reviewRequest(session: string, data: FormData) {
  return update((db) => {
    const run = active(db, "clinic:" + digest(session), new Date());
    if (!run || checkRequest(db, run.userId, run.choreId, run.care)) return;
    const { kind, child, parent, email, detail, slot } = run.care;
    if (
      !exact(data, {
        kind,
        child,
        parent,
        email,
        detail,
        ...(slot && { slot: slot.id }),
      })
    )
      return;
    const proof = reviewProof(run, careHash(run.care));
    run.ticket = "review:" + digest(session, proof);
    return { care: run.care, proof };
  });
}

function confirmRequest(session: string, proof: string) {
  return update((db) => {
    // Recheck availability, duplicate submissions and approval under the
    // receipt write lock. A review never reserves an appointment by itself.
    const now = new Date();
    const run = active(db, "review:" + digest(session, proof), now);
    if (!run || checkRequest(db, run.userId, run.choreId, run.care)) return;
    const hash = careHash(run.care);
    if (proof !== reviewProof(run, hash)) return;
    const { kind, slot } = run.care;
    const approved = db.approvals.some(
      (a) =>
        a.runId === run.id &&
        a.action === kind &&
        a.payee === clinic &&
        a.careHash === hash &&
        a.amountUsd === 0 &&
        a.status === "approved" &&
        a.used === true &&
        Date.parse(a.createdAt) >= Date.parse(run.startedAt) &&
        Date.parse(a.usedAt ?? "") >= Date.parse(a.createdAt) &&
        Date.parse(a.usedAt ?? "") <= now.getTime() &&
        now.getTime() < Date.parse(a.expiresAt),
    );
    if (!approved) return;
    const ref =
      (kind === "book" ? "APT-" : "FORM-") +
      randomBytes(5).toString("hex").toUpperCase();
    run.ticket = undefined;
    run.careReceipt = {
      kind,
      ref,
      at: now.toISOString(),
      ...(slot && { slot }),
    };
    return run.careReceipt;
  });
}

const escape = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

const style = `
*{box-sizing:border-box}
body{margin:0;background:#f3f7f6;color:#163b47;font:16px/1.5 system-ui,sans-serif}
header{background:#123f4b;color:white;border-bottom:4px solid #8ed3bd}
header div,main,footer{width:min(100% - 28px,620px);margin:auto}
header div{display:flex;gap:12px;align-items:center;padding:18px 4px;font:600 21px/1.2 Georgia,serif}
header svg{width:40px;flex:none}
main{margin-top:24px;padding:clamp(18px,5vw,36px);background:white;border:1px solid #d2e3de;border-radius:18px;box-shadow:0 8px 28px #173e4510}
footer{padding:16px 4px 32px;font-size:14px;color:#40606b}
h1{margin:4px 0 10px;font:normal clamp(28px,6vw,36px)/1.15 Georgia,serif;letter-spacing:-.02em}
p{margin:0 0 18px;color:#405d68;overflow-wrap:anywhere}
small{font-weight:700;font-size:12px;text-transform:uppercase;letter-spacing:.12em;color:#0b675a}
label,legend{display:block;font-weight:650;margin:14px 0 5px}
input,textarea,button{font:inherit}
input:not([type=radio]),textarea{display:block;padding:10px 12px;width:100%;color:inherit;border:1px solid #73929a;border-radius:8px;background:#fbfcfc}
textarea{resize:vertical;min-height:84px}
#hint{font-size:14px;color:#405d68;margin-top:6px}
button,a{display:flex;align-items:center;justify-content:space-between;padding:14px 16px;border-radius:10px;font-weight:650;cursor:pointer}
a{color:#0a6057;border:1px solid #afcec6;text-decoration:none;margin-top:10px}
a:hover,.option:hover{background:#f0f8f6}
a::after{content:"";width:8px;height:8px;border:solid currentColor;border-width:2px 2px 0 0;transform:rotate(45deg)}
button{justify-content:center;background:#07695e;color:white;width:100%;border:none;margin-top:22px}
button:hover{background:#064d48}
:focus-visible{outline:3px solid #b65a1e;outline-offset:3px}
fieldset{border:0;padding:0;margin:18px 0 0;min-width:0}
legend{padding:0}
.option{display:flex;align-items:center;gap:12px;border:1px solid #acc8c2;padding:12px;border-radius:10px;font-weight:500;margin:8px 0;cursor:pointer}
.option:has(:checked){background:#e2f5ed;border-color:#07695e}
input[type=radio]{margin:0;width:20px;height:20px;flex:none;accent-color:#07695e}
.summary p{white-space:pre-wrap;margin:0;padding:10px 0;border-bottom:1px solid #dbe8e5;color:#163b47}
.summary p:last-child{font-weight:700}
strong{display:block;border-radius:10px;background:#e2f5ed;color:#075447;padding:16px;overflow-wrap:anywhere}
`;

function page(title: string, content: string, status = 200) {
  return new Response(
    `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title} | Bright Steps</title><style>${style}</style></head>
<body><header><div><svg aria-hidden="true" viewBox="0 0 44 44" fill="none">
<circle cx="22" cy="12" r="9" fill="#ffcd80"/><path d="M4 22q18-9 36 0M9 30q13-7 26 0M15 38q7-4 14 0" stroke="#8ed3bd" stroke-width="4" stroke-linecap="round"/></svg>
${clinic}</div></header>
<main><small>Family services · Test account</small><h1>${title}</h1>${content}</main>
<footer>Use synthetic details only. This training clinic has no fees and makes no real appointments.</footer>
</body></html>`,
    {
      status,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store, no-transform",
        "Referrer-Policy": "no-referrer",
        "X-Robots-Tag": "noindex",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      },
    },
  );
}
const unavailable = () =>
  page(
    "Request unavailable",
    "<p>Open the current clinic request through Florence. This link may have expired.</p>",
    403,
  );
const invalid = () =>
  page(
    "Check your details",
    "<p>The information must match the request in Florence. Go back to check the form or ask for updated appointment times.</p>",
    400,
  );
const submit = (step: string, fields: string, button: string) =>
  `<form method="post" action="/clinic?step=${step}" autocomplete="off">${fields}<button type="submit">${button}</button></form>`;
const field = (
  name: string,
  label: string,
  type = "text",
  autocomplete = "off",
) =>
  `<label for="${name}">${label}</label><input id="${name}" name="${name}" type="${type}" required autocomplete="${autocomplete}">`;
const menu = () =>
  page(
    "How can we help?",
    `<nav aria-label="Clinic services">${kinds
      .map((kind) => `<a href="/clinic?step=${kind}">${serviceLabel(kind)}</a>`)
      .join("")}</nav>`,
  );

function requestForm(kind: CareRequest["kind"], slots: VisitSlot[]) {
  if (kind === "book" && !slots.length)
    return page(
      "No appointments available",
      "<p>Please ask Florence for times again later.</p>",
    );
  const choices =
    kind === "book"
      ? `<fieldset><legend>Available appointments</legend>${slots
          .map(
            (s) =>
              `<label class="option"><input required name="slot" type="radio" value="${escape(s.id)}">${escape(s.label)}</label>`,
          )
          .join("")}</fieldset>`
      : "";
  return page(
    serviceLabel(kind),
    `<p>All fields are required. You can review the details before submitting.</p>` +
      submit(
        "review",
        `<input name="kind" type="hidden" value="${kind}">` +
          field("child", "Child name") +
          field("parent", "Parent name") +
          field("email", "Email address", "email") +
          `<label for="detail">Notes</label><textarea id="detail" name="detail" required maxlength="180" rows="3" aria-describedby="hint"></textarea>
       <div id="hint">One line, up to 180 characters. Leave out contact details, links, prices and card numbers.</div>` +
          choices,
        "Review details",
      ),
  );
}

export function GET(req: NextRequest) {
  const query = req.nextUrl.searchParams;
  const ticket = query.get("ticket");
  const db = read();
  if (ticket !== null) {
    if (
      query.size !== 1 ||
      !ticketFormat.test(ticket) ||
      !active(db, ticket, new Date())
    )
      return unavailable();
    const login = page(
      "Family sign in",
      submit(
        "login",
        field("email", "Email address", "email", "username") +
          field("password", "Password", "password", "current-password"),
        "Sign in",
      ),
    );
    return withCookie(req, login, ticket);
  }
  const session = req.cookies.get(cookie)?.value;
  if (!session || !active(db, "clinic:" + digest(session), new Date()))
    return unavailable();
  if (query.size === 0) return menu();
  const kind = kinds.find((k) => k === query.get("step"));
  if (!kind || query.size !== 1) return invalid();
  return requestForm(kind, kind === "book" ? availableSlots(db) : []);
}

export async function POST(req: NextRequest) {
  const query = req.nextUrl.searchParams;
  const session = req.cookies.get(cookie)?.value;
  if (!session || query.size !== 1 || !query.has("step")) return unavailable();
  const data = await req.formData().catch(() => undefined);
  if (!data) return invalid();
  switch (query.get("step")) {
    case "login": {
      if (!exact(data, { email: demo.email, password: demo.password }))
        return page(
          "Sign in failed",
          "<p>Go back and use the test family account.</p>",
          401,
        );
      const token = signIn(session);
      return token ? withCookie(req, menu(), token) : unavailable();
    }
    case "review": {
      const review = reviewRequest(session, data);
      if (!review) return invalid();
      const { care, proof } = review;
      return page(
        "Review details",
        `<p>Florence will ask for your approval before submitting.</p><div class="summary">${reviewLines(
          care,
        )
          .map((line) => `<p>${escape(line)}</p>`)
          .join("")}</div>` +
          submit(
            "confirm",
            `<input type="hidden" name="proof" value="${proof}">`,
            care.kind === "book" ? "Confirm booking" : "Submit form",
          ),
      );
    }
    case "confirm": {
      const proof = data.get("proof");
      if (
        typeof proof !== "string" ||
        !/^[a-f0-9]{64}$/.test(proof) ||
        !exact(data, { proof })
      )
        return invalid();
      const receipt = confirmRequest(session, proof);
      if (!receipt)
        return page(
          "Unable to confirm",
          "<p>Check the request and approval in Florence before trying again. An appointment may no longer be available.</p>",
          409,
        );
      const confirmed = page(
        receipt.slot ? "Appointment booked" : "Form submitted",
        (receipt.slot
          ? `<p>${escape(receipt.slot.label)}</p>`
          : `<p>${serviceLabel(receipt.kind)}</p>`) +
          `<strong>Reference: ${receipt.ref}</strong>`,
      );
      return withCookie(req, confirmed, "");
    }
    default:
      return invalid();
  }
}
