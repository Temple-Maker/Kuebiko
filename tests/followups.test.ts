import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { consentQuestion, type CallbackOffer } from "@/lib/autonomy/consent";
import { root, save, type Progress } from "@/lib/autonomy/state";
import { webRecap } from "@/lib/autonomy/web-recap";
import { config } from "@/lib/config";
import { handleMailText } from "@/lib/mailbox";
import { changeMailbox, mailbox } from "@/lib/mailbox/state";
import { reservationSlot } from "@/lib/personal/confirmed";
import { handleContactText } from "@/lib/personal/contacts";
import {
  handleCallbackUpdate,
  proactiveCandidates as candidates,
} from "@/lib/personal/followups";
import { dispatchDueNudges, handleNudgeText } from "@/lib/personal/proactive";
import { handleTaskText, pairing } from "@/lib/personal/tasks";
import { read, update, type Message } from "@/lib/store";

const now = Date.parse("2026-12-13T18:00:00Z");
const minute = 60_000,
  hour = 60 * minute;
const iso = (t: number) => new Date(t).toISOString();
const digest = (s: string) => createHash("sha256").update(s).digest("hex");
const pin = {
  personId: "private-person",
  senderId: "private-line",
  spaceId: "private-space",
};
const projectId = "private-project";
const address = "private@synthetic.primitive.email";
const receipt = {
  uid: "private-uid",
  status: "accepted",
  start: iso(now + hour),
  length: 30,
  price: 0,
};

beforeEach(() => {
  const saved = {
    dataDir: config.dataDir,
    photon: config.photon,
    primitive: config.primitive,
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kuebiko-followups-"));
  config.dataDir = dir;
  config.photon = {
    mock: false,
    projectId,
    apiKey: "synthetic",
    webhookSecret: "synthetic",
    spaceId: pin.spaceId,
  };
  config.primitive = {
    mock: false,
    apiKey: "synthetic",
    webhookSecret: "synthetic",
    from: address,
    notifyTo: "",
  };
  vi.stubEnv("PHOTON_SENDER_ID", pin.senderId);
  vi.stubEnv(
    "KUEBIKO_CAL_EVENT",
    JSON.stringify({ eventTypeId: 12, free: true }),
  );
  vi.stubEnv("KUEBIKO_CONTACTS", JSON.stringify({ Sam: "sam@example.org" }));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  const network = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", network);
  update((db) => {
    db.photonSpace = pin;
  });
  return () => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    Object.assign(config, saved);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(network).not.toHaveBeenCalled();
  };
});

function inbound(text: string, extra: Partial<Message> = {}) {
  const sentAt = iso(Date.now()),
    photonId = randomUUID();
  update((db) =>
    db.messages.push({
      id: photonId,
      direction: "in",
      channel: "photon",
      at: sentAt,
      text,
      photonOrigin: { ...pin, projectId, sentAt },
      ...extra,
    }),
  );
  return { by: "photon", photonId, sentAt };
}
function outbound(text: string, extra: Partial<Message>) {
  update((db) =>
    db.messages.push({
      id: randomUUID(),
      providerId: randomUUID(),
      direction: "out",
      channel: "photon",
      mocked: false,
      at: iso(Date.now()),
      text,
      ...extra,
    }),
  );
}
function one(pattern: RegExp) {
  const rows = candidates();
  expect(rows).toHaveLength(1);
  expect(rows[0].key).toMatch(/^[a-f0-9]{64}$/);
  expect(rows[0].body).toMatch(pattern);
  expect(rows[0].body).not.toMatch(/private|@|123abc|sam\b|https?:|[0-9]/i);
  expect(rows[0].body).not.toMatch(/[“”"]|\b(?:text|type|say|exactly|code)\b/i);
  expect(rows[0].due).toBeLessThanOrEqual(Date.now());
  expect(rows[0].expires).toBeGreaterThan(Date.now());
  expect(candidates()).toEqual(rows);
  return rows[0];
}

it("correlates a real phone confirmation and the host receipt once, never a simulated clinic run", () => {
  const { photonId } = inbound("confirm reservation 123abc");
  const start = now + hour;
  const claim = {
    start,
    uid: receipt.uid,
    approval: digest(JSON.stringify([photonId])),
    slot: reservationSlot(12, start),
  };
  const claims = (record: object) =>
    update((db) =>
      Object.assign(db, { calReservations: { claims: [record] } }),
    );
  update((db) =>
    db.runs.push({
      id: "private-run",
      userId: "me",
      status: "succeeded",
      choreId: "book-appointment",
      steps: [],
      startedAt: iso(now),
      careReceipt: {
        kind: "book",
        ref: "private",
        at: iso(now),
        slot: { id: "private", label: "Private", start: iso(start) },
      },
    }),
  );
  expect(candidates()).toEqual([]);
  for (const change of [
    { uid: undefined },
    { approval: "wrong" },
    { slot: "wrong" },
    { canceled: true },
  ]) {
    claims({ ...claim, ...change });
    expect(candidates()).toEqual([]);
  }
  claims(claim);
  const row = one(/meeting/i);
  save(config.dataDir, "cal-confirmation.json", receipt);
  expect(candidates()).toEqual([row]);
  claims({ ...claim, uid: undefined });
  expect(candidates()).toEqual([row]);
  vi.setSystemTime(start);
  expect(candidates()).toEqual([]);
});

function reservationReply(text: string, reaction = false) {
  const request = inbound("reserve option 1");
  const parentId = randomUUID();
  outbound("Review a real booking with Private Provider", {
    replyTo: request.photonId,
    providerId: parentId,
  });
  const { photonId } = inbound(
    text,
    reaction ? { privateKind: "reaction", reactionTo: parentId } : {},
  );
  const start = now + hour;
  const claim = {
    start,
    uid: receipt.uid,
    slot: reservationSlot(12, start),
    approval: digest(JSON.stringify([photonId])),
    parentId,
  };
  update((db) => Object.assign(db, { calReservations: { claims: [claim] } }));
  return claim;
}

it.each(["yes", "Yes.", "YES!", "yes please", "yes!!", "sounds good", "👍"])(
  "matches a confirmed reservation with its signed reply %s",
  (text) => {
    reservationReply(text, text === "👍");
    const row = one(/meeting/i);
    update((db) => {
      db.messages.splice(2, 0, {
        id: randomUUID(),
        channel: "console",
        direction: "in",
        text: "status",
        at: iso(now),
      });
    });
    outbound("Booking confirmed", {});
    expect(candidates()).toEqual([row]);
    save(config.dataDir, "cal-confirmation.json", receipt);
    expect(candidates()).toEqual([row]);
  },
);

it.each(["👍", "yes?", "yes but later", "yes...", "yes 123abc", "no"])(
  "ignores %s as a plain reservation confirmation",
  (text) => {
    reservationReply(text);
    expect(candidates()).toEqual([]);
  },
);

it.each(["yes", "👍"])(
  "requires the original phone, exact approval and unique accepted preview for %s",
  (text) => {
    const claim = reservationReply(text, text === "👍");
    const [request, preview, approval] = read().messages;
    const rows: Message[][] = [
      [request, approval],
      [request, preview, { ...request, id: randomUUID() }, approval],
      [request, { ...preview, text: "An unrelated message" }, approval],
      [request, { ...preview, at: iso(now + 1) }, approval],
      [request, { ...preview, failed: true }, approval],
      [request, { ...preview, mocked: true }, approval],
      [request, { ...preview, providerId: undefined }, approval],
      [request, { ...preview, providerId: "different" }, approval],
      [request, { ...preview, id: randomUUID() }, preview, approval],
      [request, preview, { ...approval, id: randomUUID() }],
      [request, preview, { ...approval, photonOrigin: undefined }],
      [request, preview, { ...approval, reactionTo: "different" }],
      [request, preview, { ...approval, privateKind: "media" }],
      [
        request,
        preview,
        { ...approval, privateKind: "reaction", reactionTo: undefined },
      ],
      [
        request,
        preview,
        {
          ...approval,
          photonOrigin: { ...approval.photonOrigin!, personId: "different" },
        },
      ],
      [
        request,
        preview,
        {
          ...approval,
          photonOrigin: { ...approval.photonOrigin!, sentAt: iso(now - 1) },
        },
      ],
    ];
    for (const messages of rows) {
      update((db) => {
        db.messages = messages;
      });
      expect(candidates()).toEqual([]);
    }
    for (const change of [
      { parentId: undefined },
      { parentId: "different" },
      { approval: "wrong" },
    ]) {
      update((db) =>
        Object.assign(db, {
          messages: [request, preview, approval],
          calReservations: { claims: [{ ...claim, ...change }] },
        }),
      );
      expect(candidates()).toEqual([]);
    }
  },
);

it("discards invalid manual receipts and independently times a single callback check", () => {
  for (const change of [
    { status: "cancelled" },
    { price: 1 },
    { length: 45 },
    { uid: "" },
    { start: "invalid" },
  ]) {
    save(config.dataDir, "cal-confirmation.json", { ...receipt, ...change });
    expect(candidates()).toEqual([]);
  }
  fs.writeFileSync(path.join(config.dataDir, "cal-confirmation.json"), "{");
  const callback = { err: true, confirmed: false, at: iso(now) };
  save(config.dataDir, "clinic-callback.json", callback);
  expect(candidates()[0].due).toBe(now + 4 * hour);
  vi.setSystemTime(now + 5 * hour);
  one(/haven’t submitted it again/);
  save(config.dataDir, "clinic-callback.json", {
    ...callback,
    confirmed: true,
  });
  expect(candidates()).toEqual([]);
  save(config.dataDir, "clinic-callback.json", callback);
  vi.setSystemTime(now + 48 * hour);
  expect(candidates()).toEqual([]);
});

function approvedCallback(
  source: "text" | "webhook" | "poll" = "text",
  outcome: "failed" | "uncertain" = "failed",
) {
  const host = "private.example.org";
  const url = "https://" + host + "/appointments";
  vi.stubEnv("KUEBIKO_SITES", JSON.stringify({ Office: url }));
  vi.stubEnv("KUEBIKO_RICH_MESSAGES", "1");
  const meta = { id: "web_012345abcdef", by: "photon", started: now - 20_000 };
  const dir = path.join(root(), meta.id);
  const status: Progress = {
    at: now,
    host,
    status: outcome,
    events: 7,
    detail:
      outcome === "failed"
        ? "The site showed a submission error. Please check the form for details."
        : "I couldn’t verify whether the office received it. I won’t send a second request.",
  };
  vi.setSystemTime(now - 2 * minute);
  inbound("Please request a callback from the office.");
  vi.setSystemTime(now - minute);
  const prompt = consentQuestion(host);
  const providerId = randomUUID();
  const offer: CallbackOffer = {
    id: randomUUID(),
    url,
    digest: digest("private form"),
    contactHash: digest("private contact"),
    promptHash: digest(prompt),
    owner: pairing(read()),
    expiresAt: Date.now() + 30 * minute,
  };
  outbound(prompt, {
    id: "web_fedcba987654-" + Date.now(),
    providerId,
    callbackOffer: offer,
  });
  vi.setSystemTime(meta.started - 1);
  const approval =
    source === "text"
      ? inbound("yes")
      : inbound("👍", {
          privateKind: "reaction",
          reactionTo: providerId,
          reactionSource: source,
        });
  update((db) => {
    const accepted = db.messages[1].callbackOffer!;
    accepted.closedAt = Date.now();
    accepted.approvedBy = approval.photonId;
  });
  vi.setSystemTime(meta.started);
  save(root(), "current.json", meta);
  save(dir, "status.json", status);
  outbound(
    "I’m opening " + host + ". I’ll report back here.",
    source === "text"
      ? { replyTo: approval.photonId }
      : { id: "like-" + digest(providerId), privateKind: "reaction" },
  );
  const proofs = [
    path.join(root(), "consent-" + offer.id),
    path.join(dir, "claimed"),
    path.join(dir, "notice-" + status.at),
  ];
  for (const file of proofs)
    fs.writeFileSync(file, "", { mode: 0o600, flag: "wx" });
  vi.setSystemTime(status.at);
  outbound(status.detail, { id: meta.id + "-" + status.at });
  return { dir, meta, status, proofs };
}

it.each([
  ["text", "failed"],
  ["webhook", "uncertain"],
  ["poll", "failed"],
] as const)(
  "times a single read-only callback check for %s approval and %s outcome",
  (source, outcome) => {
    const { dir, proofs } = approvedCallback(source, outcome);
    const before = read();
    const [check] = candidates();
    expect(check).toMatchObject({
      due: now + 4 * hour,
      expires: now + 48 * hour,
    });
    vi.setSystemTime(now + 4 * hour);
    expect(one(/callback/i)).toEqual(check);
    vi.setSystemTime(now + 48 * hour - 1);
    expect(candidates()).toEqual([check]);
    vi.setSystemTime(now + 48 * hour);
    expect(candidates()).toEqual([]);
    expect(read()).toEqual(before);
    expect(fs.readdirSync(dir).sort()).toEqual([
      "claimed",
      "notice-" + now,
      "status.json",
    ]);
    for (const file of proofs) expect(fs.statSync(file).size).toBe(0);
  },
);

it("requires consent, a claimed submission and a reported terminal result without a stop or pending request", () => {
  const { dir, proofs } = approvedCallback();
  for (const file of proofs) {
    fs.unlinkSync(file);
    expect(candidates(), path.basename(file)).toEqual([]);
    fs.writeFileSync(file, "", { mode: 0o600, flag: "wx" });
  }
  for (const name of ["stop", "request.json"]) {
    save(dir, name, true);
    expect(candidates(), name).toEqual([]);
    fs.unlinkSync(path.join(dir, name));
  }
  expect(candidates()).toHaveLength(1);
});

it.each(["text", "webhook"] as const)(
  "rejects missing, altered or ambiguous callback evidence for %s",
  (source) => {
    approvedCallback(source);
    const [request, preview, approval, opening, report] = read().messages;
    const offer = preview.callbackOffer!;
    const origin = approval.photonOrigin!;
    function reject(name: string, messages: Message[]) {
      update((db) => {
        db.messages = messages;
      });
      expect(candidates(), name).toEqual([]);
    }
    const parent = (change: Partial<Message>) => [
      request,
      { ...preview, ...change },
      approval,
      opening,
      report,
    ];
    const answer = (change: Partial<Message>) => [
      request,
      preview,
      { ...approval, ...change },
      opening,
      report,
    ];
    const result = (change: Partial<Message>) => [
      request,
      preview,
      approval,
      opening,
      { ...report, ...change },
    ];
    for (const change of [
      { owner: digest("someone else") },
      { approvedBy: undefined },
      { approvedBy: request.id },
      { closedAt: undefined },
      { expiresAt: offer.closedAt! },
      { promptHash: digest("different question") },
    ])
      reject(
        Object.keys(change)[0],
        parent({ callbackOffer: { ...offer, ...change } }),
      );
    for (const changes of [
      { channel: "console" },
      { failed: true },
      { mocked: true },
      { providerId: undefined },
    ] satisfies Partial<Message>[]) {
      reject("preview " + Object.keys(changes)[0], parent(changes));
      reject("report " + Object.keys(changes)[0], result(changes));
    }
    reject("ordinary web task", parent({ callbackOffer: undefined }));
    reject("changed question", parent({ text: "Send a different request?" }));
    reject("missing origin", answer({ photonOrigin: undefined }));
    reject(
      "other person",
      answer({ photonOrigin: { ...origin, personId: "other" } }),
    );
    reject(
      "before preview",
      answer({ photonOrigin: { ...origin, sentAt: iso(now - 2 * minute) } }),
    );
    reject("mixed channel", answer({ channel: "console" }));
    reject("not permission", answer({ text: "yes but only tomorrow" }));
    if (source !== "text") {
      reject(
        "wrong reaction parent",
        answer({ reactionTo: opening.providerId }),
      );
      reject("missing reaction source", answer({ reactionSource: undefined }));
    }
    reject("interrupted approval", [
      request,
      preview,
      { ...request, id: randomUUID() },
      approval,
      opening,
      report,
    ]);
    reject("duplicate origin", [...answer({}), approval]);
    reject("duplicate parent", [
      ...answer({}),
      { ...opening, providerId: preview.providerId, id: randomUUID() },
    ]);
    reject("wrong report", result({ id: randomUUID() }));
    reject("changed report", result({ text: "Something else happened." }));
    reject("missing report", [request, preview, approval, opening]);
    reject("duplicate report", [
      ...answer({}),
      { ...report, providerId: randomUUID() },
    ]);
    reject("duplicate report provider", [
      ...answer({}),
      { ...opening, providerId: report.providerId, id: randomUUID() },
    ]);
  },
);

it("ignores other hosts, other channels, later tasks, success, cancellation and failures before submission", () => {
  const { meta, dir, status } = approvedCallback();
  for (const change of [
    { by: "web" },
    { started: now - 2 * minute },
    { started: now + 1 },
  ]) {
    save(root(), "current.json", { ...meta, ...change });
    expect(candidates()).toEqual([]);
  }
  save(root(), "current.json", meta);
  for (const change of [
    { host: "other.example.org" },
    {
      status: "succeeded",
      detail:
        "Appointment request received. No appointment time has been confirmed.",
    },
    { detail: "I stopped before submitting." },
    {
      detail:
        "The form, contact details or permission changed. I stopped without submitting.",
    },
  ]) {
    const changed = { ...status, ...change };
    save(dir, "status.json", changed);
    update((db) => {
      db.messages.at(-1)!.text = changed.detail;
    });
    expect(candidates(), changed.detail).toEqual([]);
  }
  save(dir, "status.json", status);
  update((db) => {
    db.messages.at(-1)!.text = status.detail;
  });
  const newer = { ...meta, id: "web_111111111111", started: now + 1 };
  vi.setSystemTime(now + minute);
  save(root(), "current.json", newer);
  save(path.join(root(), newer.id), "status.json", {
    ...status,
    at: Date.now(),
  });
  expect(candidates()).toEqual([]);
});

it("honors a same-attempt operator marker and replaces an old one after a fresh callback", () => {
  approvedCallback();
  vi.setSystemTime(now + 5 * hour);
  const fresh = one(/callback/i);
  const marker = { err: true, confirmed: false, at: iso(now + minute) };
  const write = (change: Partial<typeof marker> & { canceled?: boolean }) =>
    save(config.dataDir, "clinic-callback.json", { ...marker, ...change });
  write({});
  const combined = one(/callback/i);
  expect(combined.due).toBe(now + minute + 4 * hour);
  expect(combined.key).toBe(fresh.key);
  for (const resolved of [{ confirmed: true }, { canceled: true }]) {
    write(resolved);
    expect(candidates()).toEqual([]);
  }
  for (const prior of [{}, { confirmed: true }, { canceled: true }]) {
    write({ ...prior, at: iso(now - 12 * hour) });
    expect(candidates()).toEqual([fresh]);
  }
});

it.each(["automatic", "operator"] as const)(
  "never schedules another attempt after an ambiguous %s reminder when the marker changes",
  async (first) => {
    approvedCallback();
    const marker = { err: true, confirmed: false, at: iso(now + minute) };
    const file = path.join(config.dataDir, "clinic-callback.json");
    if (first === "operator")
      save(config.dataDir, "clinic-callback.json", marker);
    vi.setSystemTime(now + 5 * hour);
    const simulated = vi.fn(async () => false);
    const id = one(/callback/i).key;
    await dispatchDueNudges(simulated);
    expect(simulated).toHaveBeenCalledOnce();
    if (first === "operator") fs.unlinkSync(file);
    else save(config.dataDir, "clinic-callback.json", marker);
    vi.setSystemTime(now + 8 * hour);
    expect(one(/callback/i).key).toBe(id);
    await dispatchDueNudges(simulated);
    expect(simulated).toHaveBeenCalledOnce();
  },
);

it("honors a reminder attempted under the original operator key", async () => {
  const marker = { err: true, confirmed: false, at: iso(now + minute) };
  save(config.dataDir, "clinic-callback.json", marker);
  vi.setSystemTime(now + 5 * hour);
  const simulated = vi.fn(async () => true);
  await dispatchDueNudges(simulated);
  expect(simulated).toHaveBeenCalledOnce();
  // Reconstruct the matching local claim after the earlier operator-only
  // dispatcher already recorded delivery.
  approvedCallback();
  vi.setSystemTime(now + 8 * hour);
  await dispatchDueNudges(simulated);
  expect(simulated).toHaveBeenCalledOnce();
});

it("does not infer authorization from an error marker and a rejected reply", () => {
  approvedCallback();
  save(config.dataDir, "clinic-callback.json", {
    err: true,
    confirmed: false,
    at: iso(now),
  });
  for (const answer of [
    "no",
    "yes if they call tomorrow",
    "actually, don't send that",
  ]) {
    update((db) => {
      db.messages[2].text = answer;
    });
    expect(candidates()).toEqual([]);
  }
});

it("rejects cross-pairing and superseded proposals, even with the previous claim present", () => {
  approvedCallback();
  update((db) => {
    db.photonSpace!.personId = "unrelated";
  });
  expect(candidates()).toEqual([]);
  update((db) => {
    db.photonSpace = pin;
  });
  const preview = read().messages[1];
  const offer = {
    ...preview.callbackOffer!,
    id: randomUUID(),
    closedAt: undefined,
    approvedBy: undefined,
  };
  outbound(preview.text, { callbackOffer: offer });
  expect(candidates()).toEqual([]);
});

it.each([
  ["The office called me back.", false],
  ["I don’t need the callback anymore.", true],
] as const)(
  "closes only the verified callback follow-up for %s",
  async (text, marked) => {
    approvedCallback(marked ? "webhook" : "text", "uncertain");
    const marker = { err: true, confirmed: false, at: iso(now) };
    if (marked) save(config.dataDir, "clinic-callback.json", marker);
    save(config.dataDir, "cal-confirmation.json", {
      ...receipt,
      start: iso(now + 8 * hour),
    });
    vi.setSystemTime(now + hour);
    const before = candidates();
    expect(before).toHaveLength(2);
    const meeting = before.find((row) => /meeting/i.test(row.body));
    expect(meeting).toBeDefined();
    const reply = handleCallbackUpdate(text, inbound(text));
    expect(reply).toMatch(/callback|follow[ -]?up/i);
    expect(reply).not.toMatch(
      /\b(?:I(?:’ve|'ve| have)? (?:verified|confirmed)|(?:request|appointment) (?:is |was )?confirmed)\b/i,
    );
    vi.setSystemTime(now + 4 * hour);
    expect(candidates()).toEqual([meeting]);
    const send = vi.fn(async () => true);
    expect(await dispatchDueNudges(send)).toBe(0);
    expect(send).not.toHaveBeenCalled();
    const file = path.join(config.dataDir, "clinic-callback.json");
    if (marked)
      expect(fs.readFileSync(file, "utf8")).toBe(JSON.stringify(marker));
    else expect(fs.existsSync(file)).toBe(false);
  },
);

it("leaves questions, negation, unrelated calls and generic dismissals to other handlers", () => {
  approvedCallback();
  vi.setSystemTime(now + hour);
  const pending = candidates();
  expect(pending).toHaveLength(1);
  for (const text of [
    "The office hasn’t called me back.",
    "Did the office call me back?",
    "The office called me back?",
    "Sam called me back.",
    "Dismiss that follow-up.",
    "Never mind.",
  ]) {
    expect(handleCallbackUpdate(text, inbound(text)), text).toBeUndefined();
    expect(candidates(), text).toEqual(pending);
  }
});

it("requires a fresh signed update from the same phone after the report", () => {
  approvedCallback();
  const pending = candidates();
  expect(pending).toHaveLength(1);
  const text = "The office called me back.";
  function ignored(ctx: ReturnType<typeof inbound>) {
    handleCallbackUpdate(text, ctx);
    expect(candidates()).toEqual(pending);
  }
  vi.setSystemTime(now - 1);
  const early = inbound(text);
  vi.setSystemTime(now + 1);
  ignored(early);
  vi.setSystemTime(now + hour);
  ignored({ ...inbound(text), by: "web" });
  ignored(inbound(text, { channel: "console" }));
  ignored(inbound(text, { photonOrigin: undefined }));
  ignored(
    inbound(text, {
      photonOrigin: {
        ...pin,
        projectId,
        personId: "other",
        sentAt: iso(Date.now()),
      },
    }),
  );
  ignored(inbound("The office hasn't called me back."));
  const stale = inbound(text);
  vi.setSystemTime(Date.now() + 6 * minute);
  ignored(stale);
});

it("cannot close an operator-only callback without a verified phone attempt", () => {
  save(config.dataDir, "clinic-callback.json", {
    err: true,
    confirmed: false,
    at: iso(now),
  });
  vi.setSystemTime(now + hour);
  const pending = candidates();
  expect(pending).toHaveLength(1);
  const text = "The office called me back.";
  handleCallbackUpdate(text, inbound(text));
  expect(candidates()).toEqual(pending);
});

it("binds a short reply to this report once, even if its marker arrives later", () => {
  const { dir, status } = approvedCallback();
  const parentMessageId = read().messages.at(-1)!.providerId;
  vi.setSystemTime(now + hour);
  const text = "They just called me back!";
  expect(handleCallbackUpdate(text, inbound(text))).toBeUndefined();
  const explicit = "I got the callback.";
  expect(
    handleCallbackUpdate(explicit, {
      ...inbound(explicit),
      parentMessageId: "unrelated",
    }),
  ).toBeUndefined();
  expect(candidates()).toHaveLength(1);
  const ctx = { ...inbound(text), parentMessageId };
  expect(handleCallbackUpdate(text, ctx)).toMatch(/callback/);
  const closed = read();
  expect(handleCallbackUpdate(text, ctx)).toBeUndefined();
  expect(read()).toEqual(closed);
  save(config.dataDir, "clinic-callback.json", {
    err: true,
    confirmed: false,
    at: iso(Date.now()),
  });
  vi.setSystemTime(now + 6 * hour);
  expect(candidates()).toEqual([]);
  expect(fs.readFileSync(path.join(dir, "status.json"), "utf8")).toBe(
    JSON.stringify(status),
  );
});

it("treats a null Photon parent as unthreaded, requiring an explicit callback update", () => {
  approvedCallback();
  vi.setSystemTime(now + hour);
  const unthreaded = (text: string) =>
    handleCallbackUpdate(text, {
      ...inbound(text),
      ...JSON.parse('{"parentMessageId":null}'),
    });
  expect(unthreaded("They called me back.")).toBeUndefined();
  expect(candidates()).toHaveLength(1);
  expect(unthreaded("The clinic called me back.")).toMatch(/callback/);
  expect(candidates()).toEqual([]);
});

it("accepts a reply to the exact delivered check without erasing its delivery", async () => {
  approvedCallback();
  vi.setSystemTime(now + 4 * hour);
  const parentMessageId = randomUUID();
  await dispatchDueNudges(async (text, id) => {
    outbound(text, { id, providerId: parentMessageId });
    return true;
  });
  vi.setSystemTime(now + 5 * hour);
  const text = "I no longer need a call back.";
  expect(
    handleCallbackUpdate(text, { ...inbound(text), parentMessageId }),
  ).toMatch(/callback/);
  expect(candidates()).toEqual([]);
  expect(read()).toMatchObject({
    nudges: {
      entries: [
        { state: "accepted", at: now + 4 * hour, dismissedAt: Date.now() },
      ],
    },
  });
});

function acknowledgedCallback(text: string) {
  const job = approvedCallback("text", "uncertain");
  vi.setSystemTime(now + hour);
  const ctx = inbound(text);
  const ack = handleCallbackUpdate(text, ctx);
  expect(ack).toMatch(/callback|follow[ -]?up/i);
  outbound(ack!, { replyTo: ctx.photonId });
  vi.setSystemTime(now + 2 * hour);
  return job;
}

function recall(text = "Any updates on the callback?") {
  const ctx = inbound(text);
  const before = read();
  const answer = webRecap(text, ctx);
  expect(read()).toEqual(before);
  return answer ?? "";
}

it("preserves a verified site receipt without opening a callback follow-up", () => {
  const { dir, status } = approvedCallback();
  const detail =
    "Appointment request received. No appointment time has been confirmed.";
  save(dir, "status.json", { ...status, status: "succeeded", detail });
  update((db) => {
    db.messages.at(-1)!.text = detail;
  });
  vi.setSystemTime(now + hour);
  const text = "The office called me back.";
  expect(handleCallbackUpdate(text, inbound(text))).toBeUndefined();
  expect(recall()).toBe(detail);
  expect(candidates()).toEqual([]);
});

it.each([
  [
    "The office called me back.",
    "Any updates on the callback?",
    /called.*back/i,
  ],
  [
    "I don’t need the callback anymore.",
    "What happened with my callback?",
    /no longer needed/i,
  ],
] as const)(
  "attributes “%s” only to the owner, without changing the site result",
  (text, question, fact) => {
    const { dir, status } = acknowledgedCallback(text);
    const summary = recall(question);
    expect(summary).toMatch(/you told me/i);
    expect(summary).toMatch(fact);
    expect(summary).not.toMatch(
      /(?:site|office) confirmed|submission confirmed|request received/i,
    );
    const form = recall("Did the form go through?");
    expect(form).toMatch(/no receipt|couldn.t verify/i);
    expect(form).not.toMatch(/you told me|called.*back|no longer needed/i);
    expect(fs.readFileSync(path.join(dir, "status.json"), "utf8")).toBe(
      JSON.stringify(status),
    );
  },
);

it.each([
  "missing update",
  "changed update",
  "other sender",
  "missing acknowledgment",
  "changed acknowledgment",
  "wrong reply",
  "no provider",
  "changed pairing",
])("omits the owner update after %s", (reason) => {
  acknowledgedCallback("The office called me back.");
  update((db) => {
    const msg = db.messages.at(-2)!;
    const ack = db.messages.at(-1)!;
    if (reason === "missing update") db.messages.splice(-2, 1);
    if (reason === "changed update")
      msg.text = "The office hasn't called me back.";
    if (reason === "other sender") msg.photonOrigin!.personId = "other";
    if (reason === "missing acknowledgment") db.messages.pop();
    if (reason === "changed acknowledgment")
      ack.text = "Thanks for the message.";
    if (reason === "wrong reply") ack.replyTo = randomUUID();
    if (reason === "no provider") delete ack.providerId;
    if (reason === "changed pairing") db.photonSpace!.personId = "other";
  });
  expect(recall()).not.toMatch(/you told me/i);
});

it("never describes a generic dismissal as an update from the office", () => {
  approvedCallback();
  vi.setSystemTime(now + 4 * hour);
  const text = "Dismiss that follow-up.";
  const ctx = inbound(text);
  const ack = handleNudgeText(text, ctx);
  expect(ack).toMatch(/dismissed/i);
  outbound(ack!, { replyTo: ctx.photonId });
  expect(candidates()).toEqual([]);
  vi.setSystemTime(now + 5 * hour);
  expect(recall()).not.toMatch(/you told me/i);
});

it("recalls only a fresh question tied to this acknowledgment or its original report", () => {
  acknowledgedCallback("The office called me back.");
  const { messages } = read();
  const ask = (parentMessageId: string | undefined) => {
    const text = "Did the office call me back?";
    return webRecap(text, { ...inbound(text), parentMessageId });
  };
  expect(ask(messages.at(-1)?.providerId)).toMatch(/you told me/i);
  expect(ask(messages.at(-3)?.providerId)).toMatch(/you told me/i);
  expect(ask("unrelated")).toBeUndefined();
  const text = "What's the status of my callback?";
  const stale = inbound(text);
  vi.setSystemTime(Date.now() + 5 * minute);
  expect(webRecap(text, stale)).toBeUndefined();
  vi.setSystemTime(now + 48 * hour);
  expect(ask(undefined)).toBeUndefined();
});

it("keeps a signed callback update distinct from a missing or duplicated dismissal", () => {
  acknowledgedCallback("The office called me back.");
  const ledger = read() as ReturnType<typeof read> & {
    nudges: { dismissals: string[] };
  };
  const [token] = ledger.nudges.dismissals;
  for (const dismissals of [[], [digest("other")], [token, token]]) {
    update((db) =>
      Object.assign(db, { nudges: { ...ledger.nudges, dismissals } }),
    );
    expect(recall()).not.toMatch(/you told me/i);
  }
});

it("remembers a reply to the delivered follow-up after a topic change without scheduling again", async () => {
  approvedCallback("poll");
  vi.setSystemTime(now + 4 * hour);
  const parentMessageId = randomUUID();
  await dispatchDueNudges(async (text, id) => {
    outbound(text, { id, providerId: parentMessageId });
    return true;
  });
  vi.setSystemTime(now + 5 * hour);
  const text = "They called me back.";
  const ctx = { ...inbound(text), parentMessageId };
  const ack = handleCallbackUpdate(text, ctx);
  expect(ack).toBeDefined();
  outbound(ack!, { replyTo: ctx.photonId });
  const aside = inbound("Show me my reminders.");
  outbound("No pending reminders.", { replyTo: aside.photonId });
  vi.setSystemTime(now + 7 * hour);
  expect(recall("What happened?")).toBe("");
  expect(recall("What's the latest on my callback?")).toMatch(
    /you told me.*called you back/i,
  );
  expect(candidates()).toEqual([]);
  const send = vi.fn(async () => true);
  expect(await dispatchDueNudges(send)).toBe(0);
  expect(send).not.toHaveBeenCalled();
});

async function draft() {
  const text = "draft an email saying Private note.";
  const context = inbound(text);
  const preview = await handleMailText(text, context);
  outbound(preview!, { replyTo: context.photonId });
  return mailbox().draft!;
}

it("keeps a callback check deduplicated across scheduler polls after an ambiguous mock delivery", async () => {
  const simulated = vi.fn(async () => false);
  save(config.dataDir, "clinic-callback.json", {
    err: true,
    confirmed: false,
    at: iso(now - 4 * hour),
  });
  await dispatchDueNudges(simulated);
  vi.setSystemTime(now + 3 * hour);
  await dispatchDueNudges(simulated);
  expect(simulated).toHaveBeenCalledOnce();
});
it("offers a pending mail review only to the originating phone while it can be acted on", async () => {
  await draft();
  expect(candidates()[0].due).toBe(now + 3 * minute);
  vi.setSystemTime(now + 3 * minute);
  const before = [read(), mailbox()];
  one(/test email draft expires soon.*unsent/i);
  expect([read(), mailbox()]).toEqual(before);
  update((db) => {
    db.photonSpace!.personId = "changed";
  });
  expect(candidates()).toEqual([]);
  update((db) => {
    db.photonSpace = pin;
  });
  changeMailbox((box) => {
    box.draft!.channel = "web";
  });
  expect(candidates()).toEqual([]);
  changeMailbox((box) => {
    box.draft!.channel = "photon";
  });
  vi.setSystemTime(now + 5 * minute);
  expect(candidates()).toEqual([]);
});

it("requires a correlated confirmation time for a failed or uncertain delivery and stops after receipt", async () => {
  const d = await draft();
  changeMailbox((box) => {
    delete box.draft;
    box.last = {
      address,
      mode: "primitive",
      id: d.id,
      digest: digest(d.body),
      status: "unknown",
    };
  });
  expect(candidates()).toEqual([]);
  inbound("send email");
  vi.setSystemTime(now + hour);
  const first = one(/can’t confirm.*won’t resend/i);
  changeMailbox((box) => {
    box.last!.status = "failed";
  });
  expect(one(/didn’t go through.*won’t resend/).key).toBe(first.key);
  changeMailbox((box) => {
    box.last!.received = true;
  });
  expect(candidates()).toEqual([]);
});

it("checks the paired contact draft without sending it or including a code", async () => {
  const text = "email Sam saying Private contact note";
  await handleContactText(text, inbound(text));
  vi.setSystemTime(now + 3 * minute);
  one(/haven’t sent.*contact.*draft expires soon/i);
  await handleContactText(
    "cancel contact email",
    inbound("cancel contact email"),
  );
  expect(candidates()).toEqual([]);
});

it("checks only unanswered, active phone web questions and ignores private prompts", () => {
  const id = "web_123abcdef456";
  const dir = path.join(root(), id);
  const job = { id, by: "photon", started: now };
  const status = {
    status: "needs_input",
    at: now,
    question: "site",
    detail: "private@example.org",
  };
  save(root(), "current.json", job);
  save(dir, "status.json", status);
  vi.setSystemTime(now + 3 * minute);
  one(/answer.*earlier question.*website/i);
  save(root(), "current.json", { ...job, by: "web" });
  expect(candidates()).toEqual([]);
  save(root(), "current.json", job);
  for (const state of ["failed", "running", "succeeded", "uncertain"]) {
    save(dir, "status.json", { ...status, status: state });
    expect(candidates()).toEqual([]);
  }
  save(dir, "status.json", status);
  for (const name of ["stop", "claimed", "answer-site"]) {
    save(dir, name, true);
    expect(candidates()).toEqual([]);
    fs.unlinkSync(path.join(dir, name));
  }
  vi.setSystemTime(now + 5 * minute);
  expect(candidates()).toEqual([]);
});

it("reminds only about pending, unused phone approvals that have a live prompt", () => {
  const { photonId } = inbound("Private task");
  const runId = "private-run";
  update((db) => {
    db.runs.push({
      id: runId,
      userId: "me",
      choreId: "submit-form",
      startedAt: iso(now),
      photonRequestIds: [photonId],
      steps: [],
      status: "waiting_approval",
    });
    db.approvals.push({
      id: "private-id",
      runId,
      createdAt: iso(now),
      expiresAt: iso(now + 5 * minute),
      action: "intake",
      payee: "private",
      amountUsd: 0,
      reason: "private",
      status: "pending",
    });
  });
  vi.setSystemTime(now + 3 * minute);
  expect(candidates()).toEqual([]);
  outbound("Private prompt", { notification: { runId, purpose: "approval" } });
  one(/decision.*original request/i);
  update((db) => {
    db.runs[0].cancelRequested = true;
  });
  expect(candidates()).toEqual([]);
  update((db) => {
    db.runs[0].cancelRequested = false;
    db.approvals[0].status = "approved";
  });
  expect(candidates()).toEqual([]);
});

it("nudges an open phone task once and skips web tasks, completed items and timed reminders", async () => {
  await handleTaskText("Add task Private web task", { by: "web" });
  const task = "Add task Private errand";
  const reminder = "Remind me in 2 days to do my private errand";
  await handleTaskText(reminder, inbound(reminder));
  await handleTaskText(task, inbound(task));
  vi.setSystemTime(now + 24 * hour);
  one(/open task.*list/i);
  await handleTaskText("complete task 2", inbound("complete task 2"));
  expect(candidates()).toEqual([]);
});
