"use client";
import { useEffect, useRef, useState } from "react";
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
type State = {
  approvalId?: string;
  family?: Family;
  appointments?: string[];
  messages: Message[];
  runs: ViewRun[];
  limits: { single: number; daily: number; spent: number };
  photon: boolean;
  lessons: string[];
};
const prompts = [
  "Fill out a form",
  "Book an appointment",
  "What's in my inbox?",
  "My appointments",
];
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
      <div className="eyebrow">Spending limits</div>
      <p>${limits.single} per payment</p>
      <p>
        ${limits.spent} of ${limits.daily} today
      </p>
      <progress
        aria-label="Daily spending"
        value={limits.spent}
        max={limits.daily}
      />
      <small>I’ll always ask before paying.</small>
    </div>
  );
}

function Suggestions({
  busy,
  send,
}: {
  busy: boolean;
  send: (prompt: string) => void;
}) {
  const promptButton = (prompt: string) => (
    <button key={prompt} disabled={busy} onClick={() => send(prompt)}>
      {prompt}
    </button>
  );
  return (
    <div className="prompts">
      {prompts.map(promptButton)}
      <details
        onToggle={(e) => {
          if (e.currentTarget.open)
            e.currentTarget.scrollIntoView({ block: "nearest" });
        }}
      >
        <summary>Bills and family questions</summary>
        <div className="prompts">{familyPrompts.map(promptButton)}</div>
      </details>
    </div>
  );
}

function ChatMessage({
  message,
  onSteps,
}: {
  message: Message;
  onSteps: () => void;
}) {
  // Only Florence's trailing recap links can open a trace. The live viewer
  // comes from the active run, never a link in a message.
  const outgoing = message.direction === "out";
  const suffix = outgoing
    ? message.text.match(/ (Watch live|Steps) (https?:\/\/\S+)$/)
    : null;
  const steps = suffix?.[1] === "Steps" ? suffix[2] : undefined;
  return (
    <div className={"message " + message.direction}>
      {outgoing && <Blossom />}
      <div>
        {suffix ? message.text.slice(0, suffix.index) : message.text}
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
function Activity({ runs, lessons }: { runs: ViewRun[]; lessons: string[] }) {
  return (
    <div className="facts">
      <div className="eyebrow">Browser history</div>
      <h1>Activity</h1>
      {!runs.length && (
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
export default function Home() {
  const [state, setState] = useState<State>();
  const [tab, setTab] = useState("Chat");
  const [draft, setDraft] = useState("");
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
  const outcome = last?.current && !active && (last.error || last.summary);
  const pending = waiting && state?.approvalId;
  const empty = !latest && !last;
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
    waiting,
    outcome,
    panel,
    stale,
    sendError,
  ]);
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
        body: JSON.stringify({ text, approvalId: state.approvalId }),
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
        <span className="demo">Test family</span>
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
          <div className="eyebrow">Your household</div>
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
            <span /> {state?.photon ? "Photon configured" : "Web demo"}
            <small>Simulated payments only</small>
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
            <Activity runs={state.runs} lessons={state.lessons} />
          ) : (
            <>
              <div
                ref={log}
                className="thread"
                role="log"
                aria-label="Conversation with Florence"
              >
                {empty && (
                  <div className="intro">
                    <Blossom />
                    <h1>
                      Hi Alex, what can I<br />
                      take care of?
                    </h1>
                    <p>Type a message or tap a request to send it.</p>
                    <Suggestions busy={busy} send={send} />
                  </div>
                )}
                {state.messages.map((m) => (
                  <ChatMessage
                    key={m.id}
                    message={m}
                    onSteps={() => setTab("Activity")}
                  />
                ))}
                {outcome &&
                  !state.messages.some(
                    (m) => m.direction === "out" && m.text.includes(outcome),
                  ) && (
                    <div className={"outcome " + last.status}>
                      <strong>
                        {runTitle(last)} · {statusLabels[last.status]}
                      </strong>
                      <div>{outcome}</div>
                    </div>
                  )}
                {busy && <div className="sending">Sending…</div>}
                {!empty && !active && (
                  <div id="suggestions" hidden={panel !== "suggestions"}>
                    <Suggestions busy={busy} send={send} />
                  </div>
                )}
                {!active && (
                  <div id="feedback" hidden={panel !== "feedback"}>
                    {last ? (
                      <>
                        <p>Send feedback on your last request</p>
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
                {!active && (
                  <div className="shortcuts">
                    {!empty && (
                      <button
                        aria-expanded={panel === "suggestions"}
                        aria-controls="suggestions"
                        onClick={() =>
                          setPanel(
                            panel === "suggestions" ? null : "suggestions",
                          )
                        }
                      >
                        Suggestions
                      </button>
                    )}
                    {last && (
                      <button
                        disabled={busy}
                        onClick={() => send("What did you do?")}
                      >
                        What did you do?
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
                  <input
                    maxLength={500}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder={
                      active ? "Reply to Florence…" : "Message Florence…"
                    }
                    enterKeyHint="send"
                    aria-label="Message Florence"
                  />
                  <button aria-label="Send" disabled={busy || !canSend}>
                    ↑
                  </button>
                </form>
                <small>Test family · Simulated payments only</small>
              </div>
            </>
          )}
        </div>
      </section>
    </main>
  );
}
