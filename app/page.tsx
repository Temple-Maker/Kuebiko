"use client";
import { useCallback, useEffect, useState } from "react";

type Chore = { id: string; title: string; loginUrl: string };
type Step = { at: string; tool: string; input: unknown; output: unknown; blocked?: boolean };
type Run = { id: string; choreId: string; status: string; viewerUrl?: string; summary?: string; error?: string; steps: Step[]; stepCount?: number };
type Approval = { id: string; action: string; payee: string; amountUsd: number; reason: string };
type State = {
  chores: Chore[];
  sites: { id: string; connectedAt?: string }[];
  runs: Run[];
  lessons: { text: string }[];
  messages: { channel: string; direction: string; text: string; mocked?: boolean }[];
  limits: { maxPerPaymentUsd: number; maxDailyUsd: number };
};

const post = (url: string, body: unknown) =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());

function Viewer({ src, ratio }: { src: string; ratio: string }) {
  // aspect-ratio must match the session viewport (430x655 by default) so the stream isn't letterboxed.
  // Workaround: on high-DPR screens (every phone) the embedded viewer currently paints the stream at
  // 1/devicePixelRatio of the frame. Rendering the iframe dpr-times larger and zooming it back down
  // gives the viewer a DPR of 1, so it fills the frame and stays crisp. Taps still map correctly.
  const [dpr, setDpr] = useState(1);
  useEffect(() => setDpr(Math.max(1, Math.round(window.devicePixelRatio || 1))), []);
  return (
    <div className="viewer" style={{ aspectRatio: ratio, overflow: "hidden" }}>
      <iframe
        src={src}
        allow="clipboard-read; clipboard-write"
        style={{ border: 0, display: "block", width: `${100 * dpr}%`, aspectRatio: ratio, zoom: 1 / dpr }}
      />
    </div>
  );
}

export default function Home() {
  const [state, setState] = useState<State>();
  const [choreId, setChoreId] = useState<string>();
  const [login, setLogin] = useState<{ sessionId: string; viewerUrl: string; aspectRatio: string }>();
  const [run, setRun] = useState<Run>();
  const [approval, setApproval] = useState<Approval>();
  const [busy, setBusy] = useState(false);
  const ratio = login?.aspectRatio ?? "430 / 655";

  const refresh = useCallback(() => fetch("/api/state").then((r) => r.json()).then(setState), []);
  useEffect(() => void refresh(), [refresh]);
  useEffect(() => {
    if (!choreId && state?.chores[0]) setChoreId(state.chores[0].id);
  }, [state, choreId]);
  // Pick up the latest run after a reload (or one started from Photon / the CLI).
  useEffect(() => {
    const latest = state?.runs[0];
    if (!run && latest) fetch(`/api/runs/${latest.id}`).then((r) => r.json()).then((r) => { setRun(r.run); setApproval(r.approval); });
  }, [state, run]);

  // Poll the active run.
  useEffect(() => {
    if (!run || run.status === "succeeded" || run.status === "failed") return;
    const t = setInterval(async () => {
      const r = await fetch(`/api/runs/${run.id}`).then((x) => x.json());
      setRun(r.run);
      setApproval(r.approval);
      if (r.run.status === "succeeded" || r.run.status === "failed") refresh();
    }, 1500);
    return () => clearInterval(t);
  }, [run, refresh]);

  const connected = state?.sites.some((s) => s.id === choreId);

  async function connect() {
    setBusy(true);
    setLogin(await post("/api/connect", { choreId }));
    setBusy(false);
  }
  async function doneLoggingIn() {
    if (!login) return;
    setBusy(true);
    await post("/api/connect/done", { sessionId: login.sessionId, choreId });
    setLogin(undefined);
    setBusy(false);
    refresh();
  }
  async function start() {
    setBusy(true);
    setRun(await post("/api/runs", { choreId }));
    setBusy(false);
  }
  async function decide(approve: boolean) {
    if (!approval) return;
    await post(`/api/approvals/${approval.id}`, { approve });
    setApproval(undefined);
  }

  if (!state) return <main><p className="sub">Loading…</p></main>;
  const live = run && run.status !== "succeeded" && run.status !== "failed";

  return (
    <main>
      <h1>Personal agent</h1>
      <p className="sub">Real chores in a real browser. You approve anything that costs money.</p>

      <h2>Chore</h2>
      <div className="card stack">
        <select value={choreId} onChange={(e) => setChoreId(e.target.value)} style={{ width: "100%", font: "inherit", padding: 10, borderRadius: 10, border: "1px solid var(--line)" }}>
          {state.chores.map((c) => <option key={c.id} value={c.id}>{c.title}</option>)}
        </select>
        <p className="sub">
          {connected ? "Connected" : "Not connected"} · up to ${state.limits.maxPerPaymentUsd} per payment, ${state.limits.maxDailyUsd} a day
        </p>
      </div>

      <h2>1 · Connect the site</h2>
      {login ? (
        <div className="stack">
          <p className="sub">Log in below. Tap the browser once to take control.</p>
          <Viewer src={login.viewerUrl} ratio={ratio} />
          <p className="sub" style={{ textAlign: "center" }}>
            <a href={login.viewerUrl} target="_blank" rel="noreferrer">Open full screen</a> if typing doesn’t work on your phone.
          </p>
          <button onClick={doneLoggingIn} disabled={busy} style={{ width: "100%" }}>I’m logged in, save it</button>
        </div>
      ) : (
        <button className={connected ? "ghost" : ""} onClick={connect} disabled={busy || !choreId} style={{ width: "100%" }}>
          {connected ? "Reconnect" : "Open the site and log in"}
        </button>
      )}

      <h2>2 · Run it</h2>
      {approval && (
        <div className="card approval stack" style={{ marginBottom: 12 }}>
          <p style={{ fontSize: 20, fontWeight: 600 }}>Pay ${approval.amountUsd.toFixed(2)} to {approval.payee}?</p>
          <p className="sub">{approval.reason}</p>
          <div className="row">
            <button className="ghost" onClick={() => decide(false)}>Deny</button>
            <button onClick={() => decide(true)}>Approve</button>
          </div>
        </div>
      )}
      {run ? (
        <div className="stack">
          <div className="row">
            <span className="mono">{run.id}</span>
            <span className={`pill ${run.status}`}>{run.status.replace("_", " ")}</span>
          </div>
          {live && run.viewerUrl && <Viewer src={run.viewerUrl} ratio={ratio} />}
          {(run.summary || run.error) && <p>{run.summary ?? run.error}</p>}
          <div className="card list">
            {run.steps.slice(-8).map((s, i) => (
              <div key={i} className="row">
                <span>{s.tool}{s.blocked ? " · blocked" : ""}</span>
                <span className="mono">{JSON.stringify(s.input).slice(0, 40)}</span>
              </div>
            ))}
            {!run.steps.length && <div>Starting browser…</div>}
          </div>
          {!live && <button className="ghost" onClick={start} disabled={busy}>Run again</button>}
        </div>
      ) : (
        <button onClick={start} disabled={busy || !choreId} style={{ width: "100%" }}>{busy ? "Starting…" : "Run chore"}</button>
      )}

      {state.lessons.length > 0 && (
        <>
          <h2>What it learned</h2>
          <div className="card list">{state.lessons.map((l, i) => <div key={i}>{l.text}</div>)}</div>
        </>
      )}

      {state.messages.length > 0 && (
        <>
          <h2>Messages</h2>
          <div className="card list">
            {state.messages.map((m, i) => (
              <div key={i}>
                <span className="pill">{m.channel}{m.mocked ? " · mock" : ""}</span> {m.direction === "in" ? "← " : "→ "}
                {m.text.slice(0, 140)}
              </div>
            ))}
          </div>
        </>
      )}
    </main>
  );
}
