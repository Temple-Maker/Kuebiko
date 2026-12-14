"use client";
import { useRef, useState } from "react";

async function privatePreview(data: FormData, signal?: AbortSignal) {
  return fetch("/api/media", {
    method: "POST",
    body: data,
    signal,
    cache: "no-store",
    headers: { "x-florence-media": "1" },
  });
}

export function AttachmentChat({ disabled }: { disabled: boolean }) {
  const modal = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const [file, setFile] = useState<File>();
  const [question, setQuestion] = useState("");
  const [preview, setPreview] = useState("");
  const [answer, setAnswer] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  function clear() {
    pending.current?.abort();
    if (preview) {
      const body = new FormData();
      body.set("preview", preview);
      body.set("close", "1");
      void privatePreview(body).catch(() => {});
    }
    const input = modal.current?.querySelector("input");
    if (input) input.value = "";
    setBusy(false);
    setFile(undefined);
    setPreview("");
    setAnswer("");
    setError("");
    setQuestion("");
  }
  async function ask() {
    if (busy || (!file && !preview)) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true);
    setError("");
    const body = new FormData();
    if (preview) body.set("preview", preview);
    else if (file) body.set("file", file);
    body.set("question", question.trim());
    try {
      const response = await privatePreview(body, request.signal);
      const result = await response.json();
      if (request.signal.aborted) return;
      if (!response.ok || !result.preview || !result.answer) {
        setError(
          result.error || "Couldn’t open the attachment. Reload and try again.",
        );
        return;
      }
      setPreview(result.preview);
      setAnswer(result.answer);
      setQuestion("");
    } catch {
      if (!request.signal.aborted)
        setError("The file couldn’t be read. Try again.");
    } finally {
      if (!request.signal.aborted) setBusy(false);
    }
  }
  return (
    <>
      <button
        type="button"
        disabled={disabled}
        className="attach"
        title="Ask about a file"
        aria-label="Ask about a file"
        onClick={() => modal.current?.showModal()}
      >
        <svg width="22" height="22" viewBox="0 0 24 24" aria-hidden="true">
          <path
            d="M20.5 11.5 12 20a6 6 0 0 1-8.5-8.5l9-9a4 4 0 0 1 5.7 5.7L9 17.4a2 2 0 0 1-2.8-2.8l8-8"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
          />
        </svg>
      </button>
      <dialog
        className="private-preview"
        ref={modal}
        aria-labelledby="attachment-heading"
        onClose={clear}
      >
        <h2 id="attachment-heading">Ask about a file</h2>
        <p>
          Florence uses AI to read this file. The preview lasts up to 10 minutes
          and stays out of chat history. It can’t authorize actions.
        </p>
        {!preview && (
          <>
            <label>
              PDF or photo up to 8 MB, or M4A or CAF up to 5 MB
              <input
                type="file"
                disabled={busy}
                accept=".pdf,.jpg,.jpeg,.png,.webp,.heic,.heif,.m4a,.caf"
                onChange={(e) => {
                  const next = e.target.files?.[0];
                  if (!next) return setFile(undefined);
                  const tooBig =
                    next.size >
                    (/\.(m4a|caf)$/i.test(next.name) ? 5 : 8) * 1024 * 1024;
                  setFile(tooBig ? undefined : next);
                  setError(
                    tooBig
                      ? "That file is too large. Choose a smaller file."
                      : "",
                  );
                }}
              />
            </label>
          </>
        )}
        {file && preview && <strong>{file.name}</strong>}
        {answer && (
          <p className="attachment-answer" role="status">
            {answer}
          </p>
        )}
        <label>
          {preview ? "Follow-up question" : "Question (optional)"}
          <textarea
            rows={2}
            value={question}
            maxLength={900}
            disabled={busy}
            onChange={(e) => setQuestion(e.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <div>
          <button type="button" onClick={() => modal.current?.close()}>
            Close
          </button>
          <button
            type="button"
            disabled={busy || !file || (!!preview && !question.trim())}
            onClick={() => void ask()}
          >
            {busy ? "Reading…" : preview ? "Ask" : "Read file"}
          </button>
        </div>
      </dialog>
    </>
  );
}
