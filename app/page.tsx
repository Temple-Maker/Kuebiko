"use client";
import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { AttachmentChat } from "./attachment-chat";
import type { Family, Fact } from "@/lib/family/record";
import type { activityReview } from "@/lib/agent/feedback";
import type { Message, Run } from "@/lib/store";

type ViewRun = Pick<
  Run,
  | "id"
  | "status"
  | "summary"
  | "error"
  | "startedAt"
  | "viewerUrl"
  | "mode"
  | "modelUsd"
  | "choreId"
  | "receipt"
> & {
  review?: ReturnType<typeof activityReview>;
  events: string[];
  current: boolean;
  eventCount: number;
};
type WebJob = {
  review?: "fill" | "submit" | "book";
  reviewId?: string;
  status: "running" | "needs_input" | "succeeded" | "failed" | "uncertain";
  detail: string;
  host?: string;
  viewerUrl?: string;
  events: number;
};
type ChatRecord = Message & {
  researchSources?: string[];
  researchLinks?: string[];
};
type State = {
  webReminders?: boolean;
  webMedia?: boolean;
  approvalId?: string;
  webJob?: WebJob;
  family?: Family;
  appointments?: string[];
  messages: ChatRecord[];
  runs: ViewRun[];
  limits: { single: number; daily: number; spent: number };
  photon: boolean;
  lessons: string[];
};
const prompts = [
  "Personal tools",
  "My tasks",
  "My reminders",
  "My appointments",
  "Appointment providers",
  "Web searches left",
  "Test inbox",
];
const clinicPrompts = ["Fill out a form", "Book an appointment"];
const familyPrompts = [
  "Can you pay Maya’s therapy bill?",
  "What’s coming up for Maya?",
  "What do I owe?",
  "Dispute the duplicate charge",
];
const feedback = ["Helpful", "Not helpful", "Short updates", "More detail"];
const chores: Record<string, string> = {
  "submit-form": "Fill out a form",
  "book-appointment": "Book an appointment",
  "pay-therapy-bill": "Pay Maya’s therapy bill",
  "dispute-duplicate-charge": "Dispute a duplicate charge",
  "pay-electric-bill": "Pay the electric bill",
};
const runTitle = (run: ViewRun) =>
  chores[run.choreId] ?? run.choreId.replaceAll("-", " ");
const statusLabels = {
  running: "In progress",
  waiting_approval: "Awaiting approval",
  succeeded: "Completed",
  failed: "Stopped",
};
const titles = {
  people: "Family",
  therapy: "Therapy provider",
  electric: "Electricity",
  copay: "Speech copay",
  duplicate: "Possible duplicate",
  speech: "Speech therapy",
  iep: "IEP team",
  refill: "Refill",
  benefits: "Insurance",
};
const dates = (iso: string) =>
  new Date(iso).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
function Blossom() {
  return (
    <svg viewBox="0 0 70 70" aria-hidden="true">
      {Array.from({ length: 8 }, (_, i) => (
        <ellipse
          key={i}
          cx="35"
          cy="19"
          rx="10"
          ry="17"
          fill="#ee7954"
          transform={`rotate(${45 * i} 35 35)`}
        />
      ))}
      <circle cx="35" cy="35" r="13" fill="#ffdc82" />
      <path
        d="M29 37 Q35 44 41 37 M31 31v2 M39 31v2"
        stroke="#423227"
        strokeWidth="2.3"
        strokeLinecap="round"
        fill="none"
      />
    </svg>
  );
}
function Limits({ limits }: { limits: State["limits"] }) {
  return (
    <div className="limits">
      <div className="eyebrow">Test spending limits</div>
      <p>${limits.single} per payment</p>
      <p>
        ${limits.spent} of ${limits.daily} today
      </p>
      <progress
        aria-label="Daily spending"
        value={limits.spent}
        max={limits.daily}
      />
      <small>These limits apply to simulated payments.</small>
    </div>
  );
}

function Suggestions({
  busy,
  send,
  webReminders,
}: {
  busy: boolean;
  send: (prompt: string) => void;
  webReminders?: boolean;
}) {
  const promptButton = (prompt: string) => {
    const request =
      prompt === "Test inbox"
        ? "What's in my inbox?"
        : prompt === "Web searches left"
          ? "How many web searches do I have left?"
          : prompt === "Book an appointment" || prompt === "Fill out a form"
            ? prompt + " at Bright Steps"
            : prompt;
    return (
      <button key={prompt} disabled={busy} onClick={() => send(request)}>
        {prompt}
      </button>
    );
  };
  return (
    <div className="prompts">
      {prompts.map(promptButton)}
      <a href="/preferences">Contact details</a>
      <small className="channel-guide">
        {webReminders
          ? "Set reminders here for delivery by iMessage."
          : "Set new reminders on your paired phone."}{" "}
        Use your phone for personal email and Cal.com bookings.
      </small>
      <div
        className="clinic-prompts"
        role="group"
        aria-labelledby="clinic-label"
      >
        <div className="eyebrow" id="clinic-label">
          Bright Steps · Test clinic
        </div>
        <div className="prompts">{clinicPrompts.map(promptButton)}</div>
      </div>
      <details
        onToggle={(e) => {
          if (e.currentTarget.open)
            e.currentTarget.scrollIntoView({ block: "nearest" });
        }}
      >
        <summary>Test bills and family questions</summary>
        <div className="prompts">{familyPrompts.map(promptButton)}</div>
      </details>
    </div>
  );
}

function isHttpsLink(line: string) {
  if (!/^https:\/\/[a-z0-9.-]+(?:[/?#][^\s<>"\\\p{Cc}\p{Cf}]*)?$/iu.test(line))
    return false;
  try {
    const url = new URL(line);
    return !url.username && !url.password;
  } catch {
    return false;
  }
}

const researchPrefix = "Web research · ";
const publicCalendar =
  /^https:\/\/cal\.com\/[a-z0-9][a-z0-9_-]{0,99}\/[a-z0-9][a-z0-9_-]{0,99}$/i;

function researchFallback(lines: string[], firstCitation: number) {
  // A public calendar can accompany research, including a separate block of
  // verified slots. Keep each calendar beside its evidence. Other unscreened
  // URLs stay plain and never expose a query in the conversation.
  const calendars = lines.flatMap((line, index) =>
    index > 0 &&
    publicCalendar.test(line) &&
    (index >= firstCitation ||
      lines[index - 1].startsWith("Nothing has been booked."))
      ? [index]
      : [],
  );
  return lines.flatMap((line, index) => {
    const calendar = calendars.indexOf(index);
    if (calendar !== -1)
      return [
        "\n",
        <a
          className="reply-link"
          key={index}
          href={line}
          target="_blank"
          rel="noopener noreferrer"
        >
          Cal.com calendar{calendars.length > 1 && ` ${calendar + 1}`} ↗
        </a>,
      ];
    const plain = isHttpsLink(line)
      ? new URL(line).hostname
      : line.replace(/(?:https?:\/\/|www\.)\S+/gi, "[link omitted]");
    return index ? "\n" + plain : plain;
  });
}

function isPublicSource(href: string) {
  // Watch links and calendar downloads have their own trusted renderers.
  const url = new URL(href);
  if (typeof location !== "undefined" && url.hostname === location.hostname)
    return false;
  try {
    const path = decodeURIComponent(url.pathname);
    return (
      !/\/(?:watch|approvals?|approve|api\/calendar)(?:\/|$)/i.test(path) &&
      ![...url.searchParams.keys()].some((key) =>
        /^(?:watch|approval|activity)$/i.test(key),
      )
    );
  } catch {
    return false;
  }
}

function researchReply({
  text,
  researchSources = [],
  researchLinks = [],
}: ChatRecord) {
  // Keep the original message and exact approved destinations intact. The
  // display prefix may already be absent on a split Photon reply.
  const approved = new Set([...researchSources, ...researchLinks]);
  const standalone = approved.size === 1 && approved.has(text);
  const body = text.startsWith(researchPrefix)
    ? text.slice(researchPrefix.length)
    : text;
  const lines = body.split("\n");
  let end = lines.length;
  while (end && /^https?:\/\/\S+$/i.test(lines[end - 1])) end--;
  const answer = lines.slice(0, end).join("\n").trim();
  const sources = lines.slice(end);

  // Only a complete, screened citation group can produce links. A rejected
  // research result can still display its prose without leaking URL queries.
  if (
    !sources.length ||
    sources.length > 4 ||
    (!standalone && !answer) ||
    /https?:|www\./i.test(answer) ||
    !sources.every(
      (href) => approved.has(href) && isHttpsLink(href) && isPublicSource(href),
    )
  )
    return researchFallback(lines, end);

  const links = [...new Set(sources)].map((href) => ({
    href,
    domain: new URL(href).hostname.replace(/^www\.(?=.+\.)/, ""),
  }));
  return (
    <>
      {answer && <span>{answer}</span>}
      <div className="research-sources" role="group" aria-label="Sources">
        {links.map((link) => {
          const { href, domain } = link;
          const related = links.filter((other) => other.domain === domain);
          const label =
            related.length > 1
              ? `${domain} · ${related.indexOf(link) + 1}`
              : domain;
          return (
            <a
              key={href}
              className="source-chip"
              href={href}
              aria-label={`${label}, opens in a new tab`}
              target="_blank"
              rel="noopener noreferrer"
              dir="ltr"
            >
              <span>{label}</span>
              <span aria-hidden="true">↗</span>
            </a>
          );
        })}
      </div>
    </>
  );
}

function artifactReply({ channel, direction, text }: ChatRecord) {
  // Only the two complete console receipts can name a local PDF.
  const match =
    /^Your (one-pager|meeting brief) is ready\.\n(\/api\/artifacts\/[a-f0-9]{32})$/.exec(
      text,
    );
  if (direction !== "out" || channel !== "console" || !match) return text;
  const [, kind, href] = match;
  return (
    <>
      Your {kind} is ready.
      <a
        className="artifact-download"
        href={href}
        download
        aria-label={`Download PDF of your ${kind}. Available for 24 hours after creation.`}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.7"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M12 3v12m-5-5 5 5 5-5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4" />
        </svg>
        <span>
          <strong>Download PDF</strong>
          <small>Available for 24 hours</small>
        </span>
      </a>
    </>
  );
}

function replyText(message: ChatRecord) {
  const { text } = message;
  const lastLine = text.slice(text.lastIndexOf("\n") + 1);
  const schedule =
    text.includes("\n") && publicCalendar.test(lastLine) && lastLine;
  if (
    text.startsWith(researchPrefix) ||
    message.researchSources?.length ||
    message.researchLinks?.length ||
    (schedule && text.slice(0, -schedule.length).split("\n").some(isHttpsLink))
  )
    return researchReply(message);
  // Discard the supplied host. The authenticated calendar route is local.
  const calendar = text.match(
    /\nhttps?:\/\/[^/\s]+(\/api\/calendar\?event=[A-Za-z0-9_-]{43})$/,
  )?.[1];
  if (!schedule && !calendar) return text;
  return text.split(/(\n)/).map((line, i, parts) => {
    const last = i === parts.length - 1;
    const href = last && (calendar || schedule);
    if (!href) return line;
    return (
      <a
        key={i}
        className="reply-link"
        href={href}
        target="_blank"
        rel="noreferrer"
      >
        {href === calendar ? "Download calendar file (.ics) ↗" : line}
      </a>
    );
  });
}

function ChatMessage({
  message,
  onSteps,
}: {
  message: ChatRecord;
  onSteps: () => void;
}) {
  // Keep approval and recap links separate. The live viewer comes from the run.
  const outgoing = message.direction === "out";
  const artifact = /^Your (?:one-pager|meeting brief) is ready\b/.test(
    message.text,
  );
  const suffix =
    outgoing && !artifact
      ? message.text.match(/ (Watch live|Steps) (https?:\/\/\S+)$/)
      : null;
  const steps = suffix?.[1] === "Steps" ? suffix[2] : undefined;
  const body = suffix ? message.text.slice(0, suffix.index) : message.text;
  return (
    <div className={"message " + message.direction}>
      {outgoing && <Blossom />}
      <div>
        {artifact
          ? artifactReply(message)
          : outgoing && !suffix
            ? replyText(message)
            : body}
        {steps && <button onClick={onSteps}>See steps ↗</button>}
        {steps?.startsWith("https://app.traceroot.ai/") && (
          <a href={steps} rel="noreferrer" target="_blank">
            Open traceroot ↗
          </a>
        )}
        {message.failed && <small>Phone delivery failed</small>}
      </div>
    </div>
  );
}

function Facts({
  family,
  runs,
  appointments = [],
}: {
  family: Family;
  runs: ViewRun[];
  appointments?: string[];
}) {
  const render = (f: Fact) => {
    const mail = family.sources.find((m) => m.id === f.source)!;
    const done = runs.find(
      (r) =>
        r.current &&
        r.receipt?.invoice ===
          (f.key === "copay"
            ? "BS-104"
            : f.key === "duplicate"
              ? "BS-105"
              : "") &&
        r.status === "succeeded",
    );
    return (
      <article key={f.source + f.key}>
        <h3>
          {titles[f.key]} {done && <small>{done.receipt?.ref}</small>}
        </h3>
        <p>
          {done?.summary ||
            (f.key === "speech" && appointments.length
              ? f.text.replace("next speech therapy", "speech therapy")
              : f.text)}
        </p>
        <details>
          <summary>
            {mail.subject} · {dates(mail.date)}
          </summary>
          <div className="letter">
            <b>{mail.from}</b>
            <p>{mail.body}</p>
          </div>
        </details>
      </article>
    );
  };
  return (
    <div className="facts">
      <div className="eyebrow">Bell family</div>
      <h1>Family record</h1>
      {!!appointments.length && (
        <article>
          <h3>Confirmed clinic bookings</h3>
          {appointments.map((a) => (
            <p key={a}>{a}</p>
          ))}
        </article>
      )}
      <p>Open a subject to see the email behind it.</p>
      {Object.values(family.facts).map(render)}
      {!!family.history.length && (
        <>
          <h2>Earlier versions</h2>
          {family.history.map(render)}
        </>
      )}
    </div>
  );
}
const webStatus = {
  running: "Web task in progress",
  needs_input: "Web task needs your reply",
  succeeded: "Web task completed",
  failed: "Web task stopped",
  uncertain: "Web task outcome unconfirmed",
};

function WebTask({
  job,
  stale,
  busy,
  onStop,
  onConfirm,
  reviewShown,
}: {
  job: WebJob;
  stale: boolean;
  busy: boolean;
  onStop: () => void;
  onConfirm: (text: string) => void;
  reviewShown: boolean;
}) {
  const running = job.status === "running";
  const viewer =
    (running || job.status === "needs_input") && !stale && job.viewerUrl;
  const confirm = job.review === "book" ? "Confirm booking" : "Submit form";
  return (
    <div className={"working web-task " + job.status}>
      <div role="status">
        <strong>{webStatus[job.status]}</strong>
        <div className="web-meta">
          {job.host && (
            <>
              <bdi>{job.host}</bdi> ·{" "}
            </>
          )}
          {job.events} {job.events === 1 ? "event" : "events"}
        </div>
        <span>{job.detail}</span>
        {job.review && !job.reviewId && (
          <b>Review and reply on your paired phone.</b>
        )}
      </div>
      {(running || job.status === "needs_input") && (
        <div className="web-actions">
          {viewer && isHttpsLink(viewer) && (
            <a href={viewer} target="_blank" rel="noreferrer">
              Watch live ↗
            </a>
          )}
          {job.reviewId && (
            <button
              className="confirm-web"
              disabled={busy || stale}
              onClick={() =>
                onConfirm(reviewShown ? confirm : "Resume web task")
              }
            >
              {reviewShown ? confirm : "Review again"}
            </button>
          )}
          <button disabled={busy} onClick={onStop}>
            Stop web task
          </button>
        </div>
      )}
    </div>
  );
}

function Activity({
  runs,
  lessons,
  webTask,
}: {
  runs: ViewRun[];
  lessons: string[];
  webTask: ReactNode;
}) {
  return (
    <div className="facts">
      <div className="eyebrow">Browser history</div>
      <h1>Activity</h1>
      {webTask}
      {!webTask && !runs.length && (
        <p>When I work on a chore, you’ll see each step here.</p>
      )}
      {runs.map((r, i) => (
        <article key={r.id}>
          <small className={"status " + r.status}>
            {dates(r.startedAt)} {r.mode && "· " + r.mode} ·{" "}
            <strong>{statusLabels[r.status]}</strong>
          </small>
          <h3>{runTitle(r)}</h3>
          {r.summary && <p>{r.summary}</p>}
          {r.error && r.error !== r.summary && (
            <p className="problem">{r.error}</p>
          )}
          <p className="metrics">
            {r.eventCount} recorded {r.eventCount === 1 ? "event" : "events"}
            {r.modelUsd != null &&
              " · $" + r.modelUsd.toFixed(5) + " estimated model cost"}
          </p>
          {r.review && (
            <div className="review-result">
              <strong>
                {r.review.verified
                  ? "Approval and receipt verified"
                  : r.review.stopped
                    ? "Stopped before submission"
                    : "Outcome unverified"}
              </strong>
              <div>
                {r.review.pageReads != null && (
                  <span>{r.review.pageReads} page reads · </span>
                )}
                {r.review.traceMatches === false
                  ? "Trace mismatch"
                  : r.review.traceMatches
                    ? "Trace matched"
                    : r.review.publication === "local"
                      ? "Local review"
                      : r.review.publication === "pending"
                        ? "Checking trace…"
                        : "Trace unavailable"}
                {r.review.publication === "uploaded" &&
                  " · Evaluation uploaded"}
                {r.review.publication === "unconfirmed" &&
                  " · Upload unconfirmed"}
              </div>
              {r.review.traceUrl && (
                <a href={r.review.traceUrl} rel="noreferrer" target="_blank">
                  Open traceroot ↗
                </a>
              )}
            </div>
          )}
          {!!r.events.length && (
            <details open={i === 0}>
              <summary>
                Review {r.events.length}{" "}
                {r.events.length === 1 ? "step" : "steps"}
              </summary>
              <ol>
                {r.events.map((e, j) => (
                  <li key={j}>{e}</li>
                ))}
              </ol>
            </details>
          )}
        </article>
      ))}
      {!!lessons.length && (
        <>
          <h2>What I learned</h2>
          {lessons.map((l) => (
            <p key={l}>{l}</p>
          ))}
        </>
      )}
    </div>
  );
}
function reviewIds(state: State) {
  return {
    approvalId: state.approvalId,
    webMailId: state.messages.findLast((m) => m.channel === "console")?.id,
    webReviewId: state.webJob?.reviewId,
  };
}

export default function Home() {
  const [state, setState] = useState<State>();
  const [tab, setTab] = useState("Chat");
  const [draft, setDraft] = useState("");
  // Polling may replace a review while the owner types in another tab.
  // Typed confirmations stay bound to the state at the first keystroke.
  const typedReview = useRef<ReturnType<typeof reviewIds> | null>(null);
  const [busy, setBusy] = useState(false);
  const [stale, setStale] = useState(false);
  const [sendError, setSendError] = useState(false);
  const [panel, setPanel] = useState<"suggestions" | "feedback" | null>(null);
  const [watch, setWatch] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const polling = useRef<AbortController | null>(null);
  const last = state?.runs[0];
  const latest = state?.messages.at(-1);
  const waiting = last?.status === "waiting_approval";
  const active = last?.status === "running" || waiting;
  const job = state?.webJob;
  const webActive = job?.status === "running" || job?.status === "needs_input";
  const idle = !active && !webActive;
  const pending = waiting && state?.approvalId;
  // Runs are newest first. Never fall back to an older successful booking.
  const booking = state?.runs.find(
    (r) => r.current && r.choreId === "book-appointment",
  );
  const offerEmail =
    idle &&
    !stale &&
    booking?.status === "succeeded" &&
    booking.review?.verified &&
    (panel === "suggestions" ||
      (!panel &&
        booking === last &&
        latest?.direction === "out" &&
        latest.text === booking.summary));
  const empty = !latest && !last && !job;
  const canSend = !!draft.trim() && !/^feedback:$/i.test(draft.trim());

  async function refresh(force = false) {
    if (polling.current && !force) return;
    polling.current?.abort();
    const request = new AbortController();
    polling.current = request;
    const timeout = setTimeout(() => request.abort(), 10000);
    try {
      const r = await fetch("/api/state", {
        cache: "no-store",
        signal: request.signal,
      });
      if (!r.ok) throw Error();
      const next = await r.json();
      if (polling.current === request) {
        setState(next);
        setStale(false);
      }
    } catch {
      if (polling.current === request) setStale(true);
    } finally {
      clearTimeout(timeout);
      if (polling.current === request) polling.current = null;
    }
  }
  useEffect(() => {
    void refresh();
    if (location.search.includes("activity=")) setTab("Activity");
    setWatch(location.search.includes("watch="));
    const timer = setInterval(() => void refresh(), 1300);
    return () => {
      clearInterval(timer);
      polling.current?.abort();
      polling.current = null;
    };
  }, []);
  useEffect(() => {
    if (log.current)
      log.current.scrollTop = empty && !panel ? 0 : log.current.scrollHeight;
  }, [
    latest?.id,
    tab,
    empty,
    active,
    job?.status,
    waiting,
    offerEmail,
    panel,
    stale,
    sendError,
  ]);
  useEffect(() => {
    const thread = log.current;
    if (!thread) return;
    // Preserve the most recent answer when rotating a phone or opening the keyboard.
    let pinned = true;
    const track = () => {
      pinned =
        thread.scrollHeight - thread.scrollTop - thread.clientHeight < 32;
    };
    const resize = new ResizeObserver(() => {
      if (pinned && (!empty || panel)) thread.scrollTop = thread.scrollHeight;
    });
    thread.addEventListener("scroll", track);
    resize.observe(thread);
    return () => {
      thread.removeEventListener("scroll", track);
      resize.disconnect();
    };
  }, [tab, empty, panel, !!state]);
  useEffect(() => {
    if (panel)
      log.current
        ?.querySelector<HTMLButtonElement>("#" + panel + " button")
        ?.focus();
  }, [panel]);

  async function send(text: string, fromInput = false) {
    if (busy || !text.trim() || !state) return;
    setBusy(true);
    setSendError(false);
    try {
      const r = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text,
          ...(fromInput && typedReview.current
            ? typedReview.current
            : reviewIds(state)),
        }),
      });
      if (!r.ok) throw Error();
      if (fromInput) setDraft((value) => (value === text ? "" : value));
      setPanel(null);
      await refresh(true);
    } catch {
      setSendError(true);
    } finally {
      setBusy(false);
    }
  }
  const webTask = job && (
    <WebTask
      job={job}
      reviewShown={
        state?.messages.findLast((m) => m.channel === "console")?.text ===
        job.detail
      }
      busy={busy}
      stale={stale}
      onConfirm={(text) => {
        setTab("Chat");
        void send(text);
      }}
      onStop={() => {
        setTab("Chat");
        void send("stop web task");
      }}
    />
  );
  return (
    <main>
      <header>
        <div className="brand">
          <Blossom />
          <div>
            <b>Florence</b>
            <small>by Kuebiko</small>
          </div>
        </div>
        <nav>
          {["Chat", "Family record", "Activity"].map((t) => (
            <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>
              {t}
            </button>
          ))}
        </nav>
        <span className="demo">Purchases off</span>
        {state && (
          <div className="phone-limits">
            <button
              className="demo"
              popoverTarget="limits"
              aria-label="Spending limits"
            >
              <span>Spending </span>limits
            </button>
            <div id="limits" popover="auto">
              <Limits limits={state.limits} />
              <button popoverTarget="limits" popoverTargetAction="hide">
                Close
              </button>
            </div>
          </div>
        )}
      </header>
      <section>
        <aside>
          <div className="eyebrow">Test household</div>
          <h2>The Bells</h2>
          <div className="person">
            <span>M</span>
            <div>
              Maya Bell<small>Child</small>
            </div>
          </div>
          <div className="person">
            <span>A</span>
            <div>
              Alex Bell<small>Parent</small>
            </div>
          </div>
          {state && <Limits limits={state.limits} />}
          <div className="connection">
            <span /> {state?.photon ? "Photon configured" : "Web chat"}
          </div>
        </aside>
        <div className="panel">
          {stale && (
            <div className="alert" role="alert">
              {state
                ? "Updates paused. This conversation may be out of date."
                : "Can’t reach Florence. Check your connection or access link."}
              <button onClick={() => refresh(true)}>Retry</button>
            </div>
          )}
          {!state ? (
            !stale && (
              <p className="facts" role="status">
                Connecting to Florence…
              </p>
            )
          ) : tab === "Family record" ? (
            state.family ? (
              <Facts
                family={state.family}
                runs={state.runs}
                appointments={state.appointments}
              />
            ) : (
              <p className="facts">Waiting for the first family email.</p>
            )
          ) : tab === "Activity" ? (
            <Activity
              runs={state.runs}
              lessons={state.lessons}
              webTask={webTask}
            />
          ) : (
            <>
              <div
                ref={log}
                className="thread"
                role="log"
                aria-label="Conversation with Florence"
              >
                {empty && !panel && (
                  <div className="intro">
                    <Blossom />
                    <h1>What would you like me to do?</h1>
                    <p>
                      Describe a task in your own words. Include a public link
                      if you have one.
                    </p>
                    <small>Leave out passwords and payment details.</small>
                  </div>
                )}
                {state.messages.map((m, i, messages) => (
                  <Fragment key={m.id}>
                    {messages[i - 1]?.channel !== m.channel && (
                      <div className="channel-marker">
                        {m.channel === "photon"
                          ? m.mocked
                            ? "Test messages"
                            : "iMessage"
                          : "Web chat"}
                        {m.at && (
                          <time dateTime={m.at}>
                            {" "}
                            ·{" "}
                            {new Date(m.at).toLocaleString("en-US", {
                              month: "short",
                              day: "numeric",
                              hour: "numeric",
                              minute: "2-digit",
                            })}
                          </time>
                        )}
                      </div>
                    )}
                    <ChatMessage
                      message={m}
                      onSteps={() => setTab("Activity")}
                    />
                  </Fragment>
                ))}
                {busy && <div className="sending">Sending…</div>}
                {idle && (
                  <div
                    id="suggestions"
                    hidden={!offerEmail && panel !== "suggestions"}
                  >
                    {offerEmail && (
                      <div className="prompts booking-email">
                        <button
                          disabled={busy}
                          aria-describedby="booking-email-hint"
                          onClick={() =>
                            send("Email my Bright Steps booking confirmation")
                          }
                        >
                          Email test confirmation
                        </button>
                        <small id="booking-email-hint">
                          Review the Bright Steps email for the test inbox.
                        </small>
                      </div>
                    )}
                    <div id="suggestion-list" hidden={panel !== "suggestions"}>
                      <Suggestions
                        busy={busy}
                        send={send}
                        webReminders={state.webReminders}
                      />
                    </div>
                  </div>
                )}
                {idle && (
                  <div id="feedback" hidden={panel !== "feedback"}>
                    {last ? (
                      <>
                        <p>
                          Feedback on {runTitle(last)} · {dates(last.startedAt)}
                        </p>
                        <div className="prompts">
                          {feedback.map((option) => (
                            <button
                              key={option}
                              disabled={busy}
                              onClick={() => send("Feedback: " + option)}
                            >
                              {option}
                            </button>
                          ))}
                        </div>
                      </>
                    ) : (
                      <p>
                        After a request finishes, try “Feedback: helpful” or
                        “Feedback: more detail”.
                      </p>
                    )}
                  </div>
                )}
              </div>
              {watch && active && last.mode === "chrome" && last.viewerUrl && (
                <div className="preview">
                  <button onClick={() => setWatch(false)}>
                    Close preview ×
                  </button>
                  <img
                    alt="Current provider portal with fields masked"
                    src={"/api/runs/" + last.id + "/view?t=" + Date.now()}
                  />
                </div>
              )}
              <div className="composer">
                {sendError && (
                  <div className="alert" role="alert">
                    Delivery unconfirmed. Check the chat before trying again.
                    <button onClick={() => setSendError(false)}>Dismiss</button>
                  </div>
                )}
                {webActive && webTask}
                {active && (
                  <div className="working">
                    <div role="status">
                      <strong>{runTitle(last)}</strong>
                      <span>
                        {pending
                          ? "Waiting for your reply"
                          : waiting
                            ? "Checking approval…"
                            : last.events.at(-1) || "In progress…"}
                      </span>
                    </div>
                    <button disabled={busy} onClick={() => send("status")}>
                      Status
                    </button>
                    {last.viewerUrl &&
                      (last.mode === "chrome" ? (
                        <button onClick={() => setWatch(true)}>
                          Watch live ↗
                        </button>
                      ) : (
                        <a
                          href={last.viewerUrl}
                          rel="noreferrer"
                          target="_blank"
                        >
                          Watch live ↗
                        </a>
                      ))}
                  </div>
                )}
                {pending && (
                  <div className="decide">
                    <button disabled={busy} onClick={() => send("no")}>
                      No, stop
                    </button>
                    <button
                      disabled={busy || stale}
                      onClick={() => send("yes")}
                    >
                      Yes, go ahead
                    </button>
                  </div>
                )}
                {idle && (
                  <div className="shortcuts">
                    <button
                      aria-expanded={panel === "suggestions"}
                      aria-controls="suggestion-list"
                      onClick={() =>
                        setPanel(panel === "suggestions" ? null : "suggestions")
                      }
                    >
                      Suggestions
                    </button>
                    {last && (
                      <button
                        disabled={busy}
                        onClick={() => send("What did you do?")}
                      >
                        Last clinic task
                      </button>
                    )}
                    <button
                      aria-expanded={panel === "feedback"}
                      aria-controls="feedback"
                      onClick={() =>
                        setPanel(panel === "feedback" ? null : "feedback")
                      }
                    >
                      Feedback
                    </button>
                  </div>
                )}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (canSend) void send(draft, true);
                  }}
                >
                  {state.webMedia && idle && <AttachmentChat disabled={busy} />}
                  <textarea
                    rows={1}
                    onKeyDown={(e) => {
                      if (
                        e.key === "Enter" &&
                        !e.shiftKey &&
                        !e.nativeEvent.isComposing
                      ) {
                        e.preventDefault();
                        if (canSend) void send(draft, true);
                      }
                    }}
                    maxLength={7500}
                    value={draft}
                    onChange={(e) => {
                      if (!draft.trim()) typedReview.current = reviewIds(state);
                      setDraft(e.target.value);
                    }}
                    placeholder={
                      idle ? "Message Florence…" : "Reply to Florence…"
                    }
                    enterKeyHint="send"
                    aria-label="Message Florence"
                  />
                  <button aria-label="Send" disabled={busy || !canSend}>
                    ↑
                  </button>
                </form>
                <small>Purchases off · Clinic uses test data</small>
              </div>
            </>
          )}
        </div>
      </section>
    </main>
  );
}
