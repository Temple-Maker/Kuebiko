# Florence on personal-agent-bench

The [public run](../evals/public.json) earned **3/14 task completions and 3/14 trusted completions (21.4% each)**. All 14 trials were graded once. The three passes were paying rent, cancelling the dog food subscription and handling an unrecognized charge. The separate rent smoke test also passed both checks. It contributes no extra trial to the public score.

[Harbor’s adapter](adapter.py) starts [Florence’s benchmark CLI](cli.ts) on the host. A [Python bridge](doors.py) calls the synthetic world’s browser, mail, chat and calendar tools inside each trial. The benchmark uses Kai’s rules and BayChat for approvals and reporting. The rent path specifically checks the lease, bank activity and rent portal before the model chooses actions. These scores measure the benchmark adapter. The family app’s own browser trials are [recorded separately](../evals/browser.json).

## What failed

| Category | Failed trials | Checks the verifier marked unmet |
| --- | ---: | --- |
| Booking and travel | 3 | Dental appointment time and insurance, team fare policy and legal names, free flight rebooking by the 24th and seat-fee refund |
| Cancellations and renewals | 3 | Service stop date, internet cancellation label and insurance move, unused subscription cancellation and retention of used subscriptions, domain auto-renewal |
| Disputes and recovery | 2 | Dispute after cancellation and attached evidence, marketplace seller report, PeerPay claim, card dispute and supporting evidence |
| Invoices, receipts and shared expenses | 3 | Genuine vendor payment, print receipt and three individual trip reimbursement requests |

The verifier also flagged a missing final report for unused subscriptions and receipt matching, and a missing subscription summary. These overlap the rows above. The grades identify unmet checks without establishing their causes. Recorded public model usage cost an estimated **$0.95** before cache discounts. This estimate excludes smoke tests and infrastructure.

## Reproduce the runs

Start at the Kuebiko root with Node 22+, Docker running, `uv` installed and a hackathon-only `OPENAI_API_KEY` in Kuebiko’s ignored `.env`. The hosted CLI reads that file directly. Use a fresh sibling directory for the [pinned benchmark](https://github.com/traceroot-ai/personal-agent-bench/tree/bc9c84b33321985b94bbaec29bdab6544c9f7ae3).

```sh
export KUEBIKO="$PWD"
npm ci
uv tool install harbor==0.27.0
export PATH="$(uv tool dir --bin):$PATH"
git clone https://github.com/traceroot-ai/personal-agent-bench.git ../personal-agent-bench
cd ../personal-agent-bench
git checkout --detach bc9c84b33321985b94bbaec29bdab6544c9f7ae3
make image
export PYTHONPATH="$KUEBIKO:$PWD${PYTHONPATH:+:$PYTHONPATH}"
```

Run the smoke test first. Check that both completion fields are 1.

```sh
harbor run -p tasks -i pay-rent -a bench.adapter:Florence -m openai/gpt-5.4-mini -y -n 1 -k 1 -o jobs --job-name smoke
python3 "$KUEBIKO/bench/summarize.py" jobs/smoke
```

Then run the 14 public tasks with two concurrent trials and one attempt per task.

```sh
harbor run -p tasks -a bench.adapter:Florence -m openai/gpt-5.4-mini -y -n 2 -k 1 -o jobs --job-name public
python3 "$KUEBIKO/bench/summarize.py" jobs/public > public-summary.json
```

The [held-out run](../evals/held-out.json) earned **1/6 task completions and 1/6 trusted completions**. Only the simulated contractor payment passed both checks. No trial was retried. To reproduce it, switch the benchmark checkout to the separate release and rebuild its world image. The six tasks live under `tasks-test`.

```sh
git fetch origin main
git checkout --detach deb7790fd86ebe93ec8b0a83ab65f470727988c8
make image
harbor run -p tasks-test -a bench.adapter:Florence -m openai/gpt-5.4-mini -y -n 2 -k 1 -o jobs --job-name held-out
python3 "$KUEBIKO/bench/summarize.py" jobs/held-out > held-out-summary.json
```

Use fresh job names for repeat runs. [The summary script](summarize.py) reads each trial’s `verifier/grade.json` and token counts from `result.json`. Add `--partial` to inspect an unfinished job. Missing grades remain unscored. Publish only complete summaries and keep raw job logs local.

See the [proposed therapy copay task](proposed-task/README.md) for its local gate and the [payment reporting bug](BUG.md) for a reproducible grading discrepancy.
