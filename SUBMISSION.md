# Kuebiko · Submission draft

**Project** — Kuebiko, featuring Florence

**One line** — Florence helps parents of children with disabilities book visits, submit forms and catch duplicate therapy charges by text.

**Repository** — [Temple-Maker/Kuebiko](https://github.com/Temple-Maker/Kuebiko)

**Public experience** — [Interactive playback of 36 recorded trials](https://temple-maker.github.io/Kuebiko/). The replay is read-only.

**Live application** — [Protected conversation](https://bufing-pipeline-guarantees-measured.trycloudflare.com/) and [synthetic provider portal](https://bufing-pipeline-guarantees-measured.trycloudflare.com/portal). This temporary tunnel requires the host Mac to stay online. The presenter can open the private chat with the local Mac shortcut. Never paste the access link or a viewer token into a public submission.

**Stack** — Photon Beta iMessage with a signed, paired direct conversation. A smol machine runs the AI SDK agent with GPT-5.4 mini and host-bound credentials. Notte supplies the actual browser and synthetic vault. traceroot stores model, tool and browser spans, supports trace readback, and received both sets of evaluation replays. Primitive delivered all 12 synthetic seed emails through a signed webhook after the first phone booking. They matched the existing family record.

**Evidence** — Verified a $45 copay with autopay off and a separate $0 duplicate dispute in Notte via isolated web chat. Two same-version cloud payment runs went from 8 to 6 model calls, 27 to 25 events and $0.002714 to $0.002144 in model cost. The local Chrome study held trusted completion at 18/18 in each condition. See [evaluation and traces](README.md#evaluation). [One physical iMessage booking](evals/phone.json) matched Photon delivery, human approval, a smol worker, a real Notte session, the clinic receipt and a traceroot evaluation. Two phone payment rehearsals are still outstanding.

**Phone demo** — [Texting script and fallback](DEMO.md). The paired phone received the duplicate warning. Its payment request stopped before browser launch, with no approval or receipt. After the startup fix a fresh smol machine opened the saved training portal in Notte and verified the sign-in screen. The separate [verification log](STATUS.md) distinguishes this check from a completed payment.

**Controlled clinic** — [Four cloud workflows](evals/pilot.json) verified a new patient intake, records request and two distinct $0 appointments. The trials used signed Photon fixtures and automated approvals. Each matched its remote trace with exactly one commit. traceroot acknowledged four outcome evaluations and one preference. Across the two bookings, planner reads fell from 10 to 7 and model calls from 9 to 6. Feedback and automatic lessons were both enabled.

**[Florence V3 benchmark rerun](bench/README.md)** — [Public](evals/public.json) completion 5/14 (35.7%), trusted 4/14 (28.6%). [Released held-out set](evals/held-out.json) completion and trusted completion both 2/6 (33.3%). Harbor graded all 20 trials once. [Proposed task](bench/proposed-task/README.md) and [reproducible grading bug](bench/BUG.md).

**Submission** — Ryan submits from the [Builderbase track dashboard](https://builderbase.com/track-dashboard/personal-agents-hackathon). This draft has not been submitted.
