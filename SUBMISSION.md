# Kuebiko · Submission draft

**Project** — Kuebiko, featuring Florence

**One line** — Florence helps parents of children with disabilities keep track of care by text, catch duplicate bills and pay only the copay they approve.

**Repository** — [RyanZWhalen/kuebiko](https://github.com/RyanZWhalen/kuebiko)

**Public experience** — [Interactive playback of 36 recorded trials](https://ryanzwhalen.github.io/kuebiko/). The replay is read-only.

**Live application** — [Protected conversation](https://bufing-pipeline-guarantees-measured.trycloudflare.com/) and [synthetic provider portal](https://bufing-pipeline-guarantees-measured.trycloudflare.com/portal). This temporary tunnel requires the host Mac to stay online. The presenter can open the private chat with the local Mac shortcut. Never paste the access link or a viewer token into a public submission.

**Stack** — Photon Beta iMessage with a signed, paired direct conversation. A smol machine runs the AI SDK agent with GPT-5.4 mini and host-bound credentials. Notte supplies the actual browser and synthetic vault. traceroot stores model, tool and browser spans, supports trace readback, and received both sets of evaluation replays. The family record used synthetic mail fixtures through the Primitive ingestion path.

**Evidence** — Verified a $45 copay with autopay off and a separate $0 duplicate dispute in Notte via isolated web chat. Two same-version cloud payment runs went from 8 to 6 model calls, 27 to 25 events and $0.002714 to $0.002144 in model cost. The local Chrome study held trusted completion at 18/18 in each condition. See [evaluation and traces](README.md#evaluation). Photon confirmed first-message pairing and delivery of the status reply. Two complete iMessage rehearsals are still outstanding.

**personal-agent-bench** — Public task completion 3/14 and trusted completion 3/14. Six held-out tasks pending release at 15:45 Pacific. [Proposed task](bench/proposed-task/README.md) and [reproducible grading bug](bench/BUG.md).

**Submission** — Ryan submits from the [Builderbase track dashboard](https://builderbase.com/track-dashboard/personal-agents-hackathon). This draft has not been submitted.
