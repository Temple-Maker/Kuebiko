"use client";
import { useEffect, useRef, useState } from "react";
import type { Family, Fact } from "@/lib/family/record";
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
> & { events: string[]; current: boolean; eventCount: number };
type State = {
  approvalId?: string;
  family?: Family;
  messages: Message[];
  runs: ViewRun[];
  limits: { single: number; daily: number; spent: number };
  photon: boolean;
  lessons: string[];
};
const prompts = [
  "Can you pay Maya’s therapy bill?",
  "What’s coming up for Maya?",
  "What do I owe?",
  "Dispute the duplicate charge",
];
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
function Facts({ family, runs }: { family: Family; runs: ViewRun[] }) {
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
        <p>{done?.summary || f.text}</p>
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
          <small>
            {dates(r.startedAt)} · {r.mode || "notte"} ·{" "}
            {r.status.replace("_", " ")}
          </small>
          <h3>{r.summary || r.error || r.choreId.replaceAll("-", " ")}</h3>
          <p className="metrics">
            {r.eventCount} recorded events
            {r.modelUsd != null &&
              " · $" + r.modelUsd.toFixed(5) + " estimated model cost"}
          </p>
          <details open={i === 0}>
            <summary>Review {r.events.length} steps</summary>
            <ol>
              {r.events.map((e, j) => (
                <li key={j}>{e}</li>
              ))}
            </ol>
          </details>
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
  const [error, setError] = useState("");
  const [watch, setWatch] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  const last = state?.runs[0],
    active = last && ["running", "waiting_approval"].includes(last.status);
  const waiting = last?.status === "waiting_approval";
  async function refresh() {
    try {
      const r = await fetch("/api/state", { cache: "no-store" });
      if (!r.ok) throw Error();
      setState(await r.json());
      setError("");
    } catch {
      setError(
        "Can’t reach Florence. Check the local app or your access link.",
      );
    }
  }
  useEffect(() => {
    void refresh();
    if (location.search.includes("activity=")) setTab("Activity");
    setWatch(location.search.includes("watch="));
    const timer = setInterval(refresh, 1300);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (log.current) log.current.scrollTop = log.current.scrollHeight;
  }, [state?.messages.length, tab, active, waiting]);
  async function send(text: string) {
    if (busy || !text.trim()) return;
    setBusy(true);
    try {
      const r = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, approvalId: state?.approvalId }),
      });
      if (!r.ok) throw Error();
      setDraft("");
      await refresh();
    } catch {
      setError("That message didn’t go through. Try again.");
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
          {state && (
            <div className="limits">
              <div className="eyebrow">Spending limits</div>
              <p>${state.limits.single} per payment</p>
              <p>
                ${state.limits.spent} of ${state.limits.daily} today
              </p>
              <progress value={state.limits.spent} max={state.limits.daily} />
              <small>I’ll always ask before paying.</small>
            </div>
          )}
          <div className="connection">
            <span /> {state?.photon ? "Photon configured" : "Web demo"}
            <small>Simulated payments only</small>
          </div>
        </aside>
        <div className="panel">
          {error && (
            <div className="alert" role="alert">
              {error}
            </div>
          )}
          {tab === "Family record" ? (
            state?.family ? (
              <Facts family={state.family} runs={state.runs} />
            ) : (
              <p className="facts">Waiting for the first family email.</p>
            )
          ) : tab === "Activity" ? (
            <Activity runs={state?.runs || []} lessons={state?.lessons || []} />
          ) : (
            <>
              <div
                ref={log}
                className="thread"
                role="log"
                aria-label="Conversation with Florence"
              >
                <div className="intro">
                  <Blossom />
                  <h1>
                    Hi Alex, what can I<br />
                    take care of?
                  </h1>
                  <p>
                    I can check Maya’s schedule, pay a bill or flag a duplicate.
                  </p>
                  <div className="prompts">
                    {prompts.map((p) => (
                      <button key={p} disabled={busy} onClick={() => send(p)}>
                        {p}
                      </button>
                    ))}
                  </div>
                </div>
                {state?.messages.map((m) => (
                  <div key={m.id} className={"message " + m.direction}>
                    {m.direction === "out" && <Blossom />}
                    <div>
                      {m.text.split(" Watch live ")[0].split(" Steps http")[0]}
                      {m.text.includes(" Steps http") && (
                        <button onClick={() => setTab("Activity")}>
                          See steps ↗
                        </button>
                      )}
                      {m.direction === "out" &&
                        m.text.includes(" Steps https://app.traceroot.ai/") && (
                          <a
                            href={
                              "https://app.traceroot.ai/" +
                              m.text.split(
                                " Steps https://app.traceroot.ai/",
                              )[1]
                            }
                            rel="noreferrer"
                            target="_blank"
                          >
                            Open traceroot ↗
                          </a>
                        )}
                      {m.failed && <small>Phone delivery failed</small>}
                    </div>
                  </div>
                ))}
                {active && (
                  <div className="working">
                    {waiting
                      ? "Waiting for your reply"
                      : last.events.at(-1) || "Opening the portal…"}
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
                {waiting ? (
                  <div className="decide">
                    <button disabled={busy} onClick={() => send("no")}>
                      No, stop
                    </button>
                    <button disabled={busy} onClick={() => send("yes")}>
                      Yes, go ahead
                    </button>
                  </div>
                ) : (
                  last &&
                  !active && (
                    <button
                      className="recap"
                      onClick={() => send("What did you do?")}
                    >
                      What did you do?
                    </button>
                  )
                )}
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    void send(draft);
                  }}
                >
                  <input
                    maxLength={500}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder="Message Florence…"
                    aria-label="Message Florence"
                  />
                  <button aria-label="Send" disabled={busy || !draft.trim()}>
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
