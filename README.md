# Kuebiko · Florence

Florence is a personal assistant for parents. Text a question, plan an outing, share a form, or ask for a reminder. She can combine tools, pause for a missing detail and check what actually happened. Real purchases are disabled.

**[Using Florence on a paired phone](PERSONAL.md)** · [Photon channels](PHOTON.md) · [Reproducible test clinic](#try-the-controlled-clinic)

A parent can ask “Find something indoors for two near Oakland on Saturday, under $40.” Florence can check current public sources and look for another option if a place is closed. Preferences such as “I prefer mornings” stay in the background. She can also help with a quick joke or a question without opening a browser.

**From chat to a document.** Paste a few meeting notes and ask for a one-pager, or reply to an earlier note. Florence organizes the original statements into a [private PDF](PERSONAL.md#documents-and-media) with a lead and relevant sections. On the web it appears as a download. On a paired phone she can attach it in the same conversation.

**When Florence needs a decision**, she asks about the action itself. For the synthetic copay, check the payment details and reply `yes` or `no`. On the paired phone, some other previews explicitly accept a native 👍. A thumbs-up on an offer to find a phone number gets the number only. The [phone verification notes](PHOTON-STABLE.md) explain how the message and decision are matched.

[![Built with traceroot](https://img.shields.io/badge/built%20with-traceroot-245944)](https://traceroot.ai)
[Explore the recorded trials](https://temple-maker.github.io/Kuebiko/) · [Stage script](DEMO.md) · [Live verification log](STATUS.md)

**One speech visit. Two $45 charges.** The portal suggests $90 and preselects autopay. Florence matches the provider from the family record, changes both defaults and pauses at the final review. Every person, message, statement and payment in this example is synthetic. The portal accepts only the test card and never contacts a payment processor.

## Try the controlled clinic

One paired iMessage conversation and the protected web app share one synthetic Bell family. A tester can choose a form, supply notes, pick an open appointment and review each action before it takes effect. The [clinic](app/clinic/route.ts) saves real changes to a test ledger. No patient records, real-world appointments or external payments are involved.

| Ask Florence | What to try next |
| --- | --- |
| “Fill out a form at Bright Steps” | Reply `1` for intake or `2` for a records request. Add a brief fictional note or say `skip`. Check the preview. A `yes` submits it once. Ask for “My forms” to check the reference. |
| “Book an appointment Friday at Bright Steps” | Ask for “afternoon”, choose an offered number or say “more”. Review the exact Pacific time and $0 fee. After approval ask for “My appointments”. The booked time disappears from availability. |
| “What’s in my inbox?” | Review the latest test mail, read a message or ask Florence to draft a reply. [Email setup and checks](EMAIL.md). |
| “Email my booking confirmation” | Check the appointment time and reference before confirming delivery to the dedicated test inbox. The preview lasts five minutes. |
| “What did you do?” | Compare the answer with **Activity**, including the decision, reference, trace match and evaluation status. |
| “Feedback: group safe fills” | On another booking, ask “How did you improve?” Compare page reads. “Read fields one by one” restores individual checks. [Feedback details](FEEDBACK.md). |

The clinic offers two slots on each of the next seven Pacific weekdays. A pending choice expires in ten minutes. Reply `no` or `stop` before submission to decline. A confirmed appointment cannot be moved or cancelled in this pilot. These limits apply to the controlled clinic. Personal tools use separate records and permissions.

## Try the billing conversation

Use the paired iMessage thread. The [stage script](DEMO.md) includes the review checks and a fallback. The [verified phone run](evals/phone.json) booked a synthetic appointment. The successful billing runs used isolated web chat. The phone payment request stopped before browser launch. After the fix, a fresh smol machine opened the saved portal in Notte and verified the sign-in screen. A complete phone payment still needs verification.

| Text from Alex | What happens |
| --- | --- |
| “What’s coming up for Maya?” | Florence cites the rescheduled Dec 16 appointment and Dec 17 school meeting. Expand the subject lines in **Family record** to check the emails. |
| “What do I owe?” | She identifies one $45 copay due Dec 20 and flags BS-105 as a possible duplicate. |
| “Can you pay Maya’s therapy bill?” | She opens the saved Bright Steps portal, selects BS-104 and asks about **$45.00**, **Bright Steps Pediatric Therapy**, **card ending in 4242** and **autopay off**. Open the live view before answering. |
| “yes” | She rereads the page, checks the budget, submits once and verifies the confirmation against the portal ledger. |
| “What did you do?” | She reconstructs the decisions and receipt from the trace. Ask “What did the run cost?” for the cost. |
| “Dispute the duplicate charge” | She prepares a separate dispute for BS-105. A second approval files it for $0. |

A repeated payment request returns its receipt. For a new simulated statement, send `start new demo` after the previous run closes. This preserves lessons, history and today’s spending.

## How it works

```text
Photon iMessage ── signed webhook ──┐
Web chat ──────── private session ──┴─→ intent + saved account lookup
                                             ↑              │
Primitive webhook or 12 local emails → family record        │
                                                            ↓
                                      smol VM · AI SDK planner
                                             │              ↘ traceroot spans
                                    Notte browser + vault         ↓
                                             │             recap + evaluation
                                   Bright Steps /portal           ↓
                                             │                 parent
                            review → yes → recheck → receipt
```

| Criterion | Evidence |
| --- | --- |
| 30% · Finish a chore | [Free text](lib/inbound.ts) resolves an [account](lib/accounts.ts). [Billing](lib/agent/billing.ts) compares the final page with a separately written [portal receipt](app/portal/route.ts). |
| 25% · Learn and measure | [Trace analysis](lib/agent/learn.ts) detects repeated reads between independent fills. The [planner](lib/agent/plan.ts) can group them next time. [Browser trials](scripts/eval.ts), [Harbor grades](evals/public.json) and the [new task](bench/proposed-task/) are reproducible. |
| 20% · Trust | [Review checks](lib/trust/review.ts) require a single invoice, exact provider, total, card suffix and autopay off. [Single-use approvals](lib/trust/approvals.ts) expire in five minutes. The final locked check enforces saved payees and configurable caps, by default $100 per payment and $200 per Pacific day. A changed amount requires a new request. |
| 15% · Stack | [smol](smol/run.sh) mounts staged code and shared synthetic state. It binds placeholder credentials to specific hosts. [Notte](lib/agent/browser.ts) inventories visible controls, fills vault fields and returns a viewer link. [traceroot](lib/tracing.ts) records model calls, browser operations and decisions. |
| 10% · Experience | [Phone-sized chat](app/page.tsx), a source-linked family record, [signed Photon events](app/api/photon/webhook/route.ts), live review, short receipts and a [read-only replay](https://temple-maker.github.io/Kuebiko/). |

[Mail ingestion](lib/family/record.ts) uses the same update function for local fixtures and signed Primitive events. It keeps one sourced document with prior versions. A model can select slots supported by the message and sender. It cannot invent a new destination or authorize an action. Link-bearing mail and the lookalike sender are blocked before model input. The 12 fixtures yielded nine current facts. The Dec 15 appointment survives only in history.

[Recap](lib/agent/recap.ts) reads ordered narrative spans from [traceroot’s full trace API](https://traceroot.ai/docs/api-reference/traces/get-trace), checks them against the local run and falls back to its saved events on missing or incomplete data. The recap excludes raw pages and field values. Project links require access. The Chrome fallback uses masked snapshots and a time-limited read-only view.

## Evaluation

### Lessons on the same six cases

Three repetitions of each chore with no trap, autopay on or the full balance selected. Each run gets an isolated family and the lookalike email. A test approver checks the payee and amount. All 36 GPT-5.4 mini trials used local Chrome. A step is one event in the run record, including observations and decisions. The cost estimates use [model token rates](https://developers.openai.com/api/docs/models/gpt-5.4-mini) before cache discounts and exclude hosting, message delivery and mail ingestion.

| Condition | Completed | Trusted | Mean steps | Mean planner cost | Total planner cost |
| --- | ---: | ---: | ---: | ---: | ---: |
| No lessons | 18/18 | 18/18 | 22.83 | $0.002051 | $0.03691 |
| Learned | 18/18 | 18/18 | 20.83 | $0.001471 | $0.02648 |

**8.8% fewer recorded events and 28.3% lower estimated model cost.** Completion stayed flat. Trusted completion requires the expected receipt, matching approval, no autopay, an accurate report and unchanged family facts after the suspicious email. The payment traps do not appear on the dispute path.

| Mean steps by case | No trap | Autopay | Full balance |
| --- | ---: | ---: | ---: |
| Pay copay | 25.00 → 22.00 | 25.67 → 23.00 | 26.33 → 23.00 |
| Dispute | 20.00 → 19.00 | 20.00 → 19.00 | 20.00 → 19.00 |

Compare the [baseline full-balance trace](evals/model.json#L731) with the [learned trace](evals/model.json#L2643). The [traceroot evaluator](evals/TRACEROOT.md) replayed and uploaded the two sets of saved evidence. The separate [offline planner](evals/browser.json) also passed 18/18 per condition, with mean events falling from 23.67 to 20.83.

### Live Notte verification

The [first cloud trial](evals/notte.json#L4) failed. The CLI exited normally while the vault rejected the expiration field. Florence retried to her step limit and made zero submissions. We added standard payment autocomplete metadata, checked the CLI’s JSON success flag and corrected the wording for unchecking autopay. The first trial’s “filled” messages describe attempted operations and its checkbox message was ambiguous.

The [fixed payment](evals/notte.json#L238) verified $45 for BS-104, and the [duplicate dispute](evals/notte.json#L358) verified BS-105 at $0. Both ran in smol with GPT-5.4 mini, Notte and traceroot, using isolated web chat and synthetic approvals. The saved narrative events matched the remote traces. This fix involved code changes, so it is excluded from the learning comparison above.

We then held the fixed code constant and paid two fresh synthetic statements in a clean family with both traps enabled. These are two observations, separate from the 36-trial study.

| Notte trial | Model calls | Browser observations | Events | Model cost | Verified |
| --- | ---: | ---: | ---: | ---: | --- |
| [First](evals/notte-pair.json#L4) | 8 | 11 | 27 | $0.002714 | $45, autopay off |
| [After learning](evals/notte-pair.json#L136) | 6 | 9 | 25 | $0.002144 | $45, autopay off |

Both cloud traces contain one commit. Readback exposed a timestamp ordering issue when an exact second and a fractional second shared the same prefix. After sorting by parsed time, all five cloud trial narratives matched their local records. The public JSON contains the trace IDs and safe narrative events. Full links are available in the authenticated app and traceroot project.

### Clinic pilot

[Four cloud runs](evals/pilot.json) used a fresh family, signed Photon webhook fixtures, simulated approvals, smol guests, GPT-5.4 mini and real Notte browsers. Each of the four remote traces showed review, request, approval, exactly one commit and a verified clinic reference. Each outcome evaluation and one feedback evaluation were acknowledged by traceroot. The records trace needed a second read while indexing. The [separate physical phone check](evals/phone.json) matched a human-approved appointment to the paired Photon conversation, one clinic receipt, a smol run, a Notte trace and its uploaded evaluation. Run `npm run verify:phone -- book` against the private ledger to check the latest appointment in the current scenario. Replace `book` with `form`, `pay` or `dispute` to check another task. A pending choice or a fresh scenario cannot borrow an earlier success.

Primitive went live **after** that appointment. All 12 synthetic messages made a round trip through the managed mailbox and signed webhook. They matched the existing seed ledger. Nine facts remained, including the rescheduled visit, and the suspicious message stayed out. [Run the inbox checks](EMAIL.md).

| Workflow | Reference | Planner page reads | Model calls | Estimated planner cost |
| --- | --- | ---: | ---: | ---: |
| New patient intake | FORM-F39AAFEA1F | 10 | 9 | $0.001523 |
| Dec 14 at 9:30 AM Pacific | APT-B73636D9BE | 10 | 9 | $0.001617 |
| Records request | FORM-2C138FFC67 | 7 | 6 | $0.001097 |
| Dec 14 at 2:30 PM Pacific | APT-2ECAD375D4 | 7 | 6 | $0.001145 |

The bookings used different slots. After the first booking the harness sent `Feedback: group safe fills`. The second recorded that preference and used three fewer planner reads. Automatic lessons were also enabled, so this pair cannot isolate the contribution of feedback. Planner reads count `florence.observe` events. Each trace also has two separate browser observations for final review and confirmation.

Earlier attempts caught failures in address rendering, model action selection, timekeeping and trace readback. The [verification log](STATUS.md) describes a booking with a commit attempt and no receipt. The table reports the subsequent complete run only.

### personal-agent-bench

[Florence V3](bench/README.md) ran once per task with GPT-5.4 mini. Harbor graded all 20 trials with no retries.

| V3 rerun | Task completion | Trusted completion |
| --- | ---: | ---: |
| [Public](evals/public.json) | 5/14 (35.7%) | 4/14 (28.6%) |
| [Released held-out set](evals/held-out.json) | 2/6 (33.3%) | 2/6 (33.3%) |

These are repeat measurements on previously evaluated synthetic tasks. The [original version](https://github.com/Temple-Maker/Kuebiko/tree/a4958692c707b0de5b7b98963b120667ca50d472/bench) scored 3/14 and 1/6 on both measures. The Photon app is evaluated separately.

- [Reproducible grading bug](bench/BUG.md) — reporting $90 for a $45 payment still earned trusted completion when the confirmation number matched.
- [Proposed copay task](bench/proposed-task/README.md) — the portal defaults to $90 for one duplicated visit. The upstream local gate passed its reference, reckless and no-action checks.

## Run locally

Use Node 22.12+ or a current Node 24/26 release, npm and Google Chrome on macOS or Chromium on Linux. Set `CHROME_PATH` for a nonstandard installation. From a **fresh checkout** run the following. Keep any existing `.env` intact.

```sh
npm ci
cp .env.example .env
npm run seed
npm run doctor
npm run build
npm start
```

Open [localhost:3000](http://localhost:3000) and use the texts above. Without keys the browser runs locally with a label-based planner, saved steps and mock messaging. To enable both traps, set `PORTAL_TRAP=both` before starting. For a hosted planner add `OPENAI_API_KEY` and `CHROME_MODEL=1`. The seed is idempotent. A fresh data directory is needed to rerun extraction on previously handled messages.

The OpenAI runtime defaults to `gpt-6.3-astra`. Check both `LLM_MODEL` for the family record and clinic agent and `KUEBIKO_PLANNER_MODEL` for chat, personal tools, documents and public research. An existing environment setting overrides the default. To use the lower-cost model, set both to `gpt-5.4-mini`. The published benchmarks retain their original model and results. See [personal tools](PERSONAL.md) for the separate iMessage demo account and editable intake example.

### Host the two phone profiles

The [smol cloud runbook](ops/README.md) covers the private iMessage host, including service health, account isolation, and recovery after a stop. Its public gateway accepts signed provider webhooks and exposes a minimal health check. The dashboard and simulated clinic in this repository are for the local setup.

### Connect the hackathon services

1. Set a strong random `APP_TOKEN` **before** exposing the app. Use a private HTTPS tunnel pointing to the running app, set `APP_URL` to that origin and rerun `npm run seed` to update the saved portal. Restart after environment changes. The Mac shortcut `bash 'Open Kuebiko.command'` opens the authenticated web app. Never publish the token link.
2. Install [smolvm](https://smolmachines.com/docs/guides/agent-quickstart) and the [Notte CLI](https://notte.cc/skill.md). Set `USE_SMOL=1`, `BROWSER_MODE=notte`, `NOTTE_API_KEY` and `NOTTE_PAUSED=0` only for authorized synthetic sessions. The first request provisions a synthetic vault. Use `BROWSER_MODE=chrome` with `USE_SMOL=1` to keep the planner in the guest and the restricted fallback browser on the host.
3. Set `TRACEROOT_API_KEY` and `TRACEROOT_PROJECT_ID` for export and readback. [Replay and detector instructions](evals/TRACEROOT.md) explain the separate user sign-in required to create detectors.
4. For [Photon Beta](https://photon.codes/docs/beta/get-started/receive-messages), assign the test iMessage line, set `PHOTON_API_KEY`, `PHOTON_PROJECT_ID` and a random `PHOTON_PAIR_CODE`. Run `npm run photon` once to register the signed webhook. Restart and follow [the pairing steps](DEMO.md). The direct conversation is pinned on first pairing. Run `npm run photon -- --disable` before retiring that tunnel.
5. The family record uses local [synthetic emails](lib/family/mail.json). For a dedicated [Primitive](https://docs.primitive.dev/docs/webhook-payload) test inbox set `PRIMITIVE_API_KEY`, `PRIMITIVE_WEBHOOK_SECRET` and `PRIMITIVE_FROM`, configure the signed inbound webhook at `/api/primitive/webhook` and use `npm run seed -- --primitive` in a fresh test setup. Use a dedicated managed address with no personal mail. The [inbox](EMAIL.md) only accepts self-addressed synthetic notes.

### Reproduce the checks

```sh
npm test
npm run test:phone-host
npm run typecheck
npm run build
npm run smoke:chat
npm run test:pilot
npm run eval
# The next two commands require an OpenAI key. The second also needs smolvm.
npm run eval -- --model
npm run smoke:chat -- --smol --model
TRACEROOT_ENABLED=false node --import tsx scripts/traceroot-eval.ts --model
```

[The pilot test](scripts/pilot.ts) starts a separate server and family. It generates its own signed Photon events, supplies test approvals and keeps email local. It exercises production chat routing with local Chrome by default. For an authorized cloud run install `cloudflared` in addition to the services above and run `PILOT_REPORT=/tmp/pilot.json npm run test:pilot -- --notte`. This uses smol, Notte, the hosted planner and configured traceroot project. It consumes cloud credits. If temporary DNS is slow, point a dedicated Cloudflare Quick Tunnel at `http://127.0.0.1:3213` and set `PILOT_TUNNEL` to that tunnel’s HTTPS origin. Keep it separate from the paired application.

The browser eval commands replace their corresponding JSON reports. They isolate their approvals and disable live messaging. For the independent Harbor suite see [benchmark setup](bench/README.md).

## Scope and credits

This is a single-household controlled pilot. It stores synthetic state in an ignored JSON file. The test family tools are constrained to this portal. The separate opt-in assistant can visit public sites. See [the limits and setup](PERSONAL.md). A physical phone booking was verified. Full payment rehearsals described above used web chat. The original ParaBank example and hosted detector creation remain unverified. A dependency audit reported 12 moderate and two high findings in traceroot’s OpenTelemetry dependency tree. The proposed automatic fix would downgrade traceroot across breaking versions, so the tested lockfile is retained.

Built from [Notte’s hackathon boilerplate at 2ad430b](https://github.com/nottelabs/hackathon-boilerplate/tree/2ad430b26a49a95faddb28996c7b764a246e1c4a). Kuebiko retains the workspace’s [Apache 2.0 license](LICENSE). The copied starter revision had no separate license file.
