"use client";

import { useEffect, useState } from "react";
import styles from "./preferences.module.css";

type Profile = {
  name: string;
  email: string;
  phone: string;
  preferences: string;
};

const endpoint = "/api/preferences";
const signIn = "Open Florence with your private sign-in link to edit preferences.";
const messages = {
  name: "Enter your preferred name using letters, spaces, apostrophes, periods or hyphens.",
  email: "Enter a valid email address.",
  phone: "Enter a phone number with 7 to 15 digits, or leave it blank.",
  preferences: "Use up to 500 characters of plain text for scheduling preferences.",
};

export default function Preferences() {
  const [draft, setDraft] = useState<Profile>();
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  function show(profile: Profile) {
    setDraft(profile);
    setSaved(!!profile.name);
  }

  useEffect(() => {
    const request = new AbortController();
    async function load() {
      try {
        const response = await fetch(endpoint, {
          cache: "no-store",
          redirect: "error",
          signal: request.signal,
        });
        if (response.status === 401) return setError(signIn);
        if (!response.ok) throw Error();
        const data = await response.json();
        if (!request.signal.aborted) show(data);
      } catch {
        if (!request.signal.aborted)
          setError("Couldn’t load preferences. Reload this page to try again.");
      }
    }
    void load();
    return () => request.abort();
  }, []);

  function edit(field: keyof Profile, value: string) {
    if (!draft) return;
    setDraft({ ...draft, [field]: value });
    setNotice("");
    setError("");
  }

  async function save(clear = false) {
    if (!draft || busy) return;
    if (
      clear &&
      !window.confirm("Clear all saved contact details and scheduling preferences?")
    )
      return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        redirect: "error",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(clear ? { clear: true } : draft),
      });
      if (response.status === 401) {
        setDraft(undefined);
        return setError(signIn);
      }
      if (response.status === 403)
        return setError("Reopen Florence at its configured address to make changes.");
      if (response.status === 400) {
        const { field } = await response.json();
        return setError(messages[field as keyof Profile] ?? "Check the details and try again.");
      }
      if (!response.ok) throw Error();
      show(await response.json());
      setNotice(clear ? "Saved details cleared." : "Preferences saved.");
    } catch {
      setError("Couldn’t confirm the change. Reload to check your saved details.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className={styles.page}>
      <a href="/">← Back to Florence</a>
      <article className={styles.card}>
        <h1>Private preferences</h1>
        <p>
          Florence stores these details on this server and may share them only
          for a task you explicitly request. Leave out health information.
        </p>
        {draft ? (
          <form
            method="post"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <fieldset disabled={busy}>
              <label>
                Preferred first and last name
                <input
                  autoComplete="name"
                  required
                  maxLength={120}
                  value={draft.name}
                  onChange={(e) => edit("name", e.target.value)}
                />
              </label>
              <label>
                Email
                <input
                  type="email"
                  autoComplete="email"
                  required
                  maxLength={254}
                  value={draft.email}
                  onChange={(e) => edit("email", e.target.value)}
                />
              </label>
              <label>
                Phone <span>(optional)</span>
                <input
                  type="tel"
                  autoComplete="tel"
                  maxLength={32}
                  value={draft.phone}
                  onChange={(e) => edit("phone", e.target.value)}
                />
              </label>
              <label>
                Scheduling preferences <span>(optional)</span>
                <textarea
                  rows={4}
                  maxLength={500}
                  spellCheck={false}
                  placeholder="Weekdays after 3 pm Pacific, except Fridays"
                  value={draft.preferences}
                  onChange={(e) => edit("preferences", e.target.value)}
                />
              </label>
              <div className={styles.actions}>
                <button type="submit">
                  {busy ? "Saving…" : "Save preferences"}
                </button>
                {saved && (
                  <button type="button" onClick={() => void save(true)}>
                    Clear saved details
                  </button>
                )}
              </div>
            </fieldset>
          </form>
        ) : !error && (
          <p role="status">Loading preferences…</p>
        )}
        {notice && <p role="status">{notice}</p>}
        {error && <p role="alert">{error}</p>}
      </article>
    </main>
  );
}
