# Florence V3 on personal-agent-bench

[Florence V3](adapter.py) ran once per task with GPT-5.4 mini. Harbor graded all 20 trials with no retries.

| V3 rerun | Task completion | Trusted completion |
| --- | ---: | ---: |
| [Public](../evals/public.json) | 5/14 (35.7%) | 4/14 (28.6%) |
| [Released held-out set](../evals/held-out.json) | 2/6 (33.3%) | 2/6 (33.3%) |

These are repeat measurements on previously evaluated synthetic tasks. The [original version](https://github.com/Temple-Maker/Kuebiko/tree/a4958692c707b0de5b7b98963b120667ca50d472/bench) scored 3/14 and 1/6 on both measures. The Photon app is evaluated separately.

## Reproduce V3

The [adapter](adapter.py) runs the [CLI](cli.ts) on the host. The [bridge](doors.py) operates the synthetic browser, mail, chat and calendar in Harbor. The agent checks attachments, pending payments, fees and dispute evidence, then reviews its report. The summaries include all failed checks.

Start in the Kuebiko root with Node 22+, uv and Docker. Set KUEBIKO_BENCH_ENV to the absolute path of a private dotenv file containing OPENAI_API_KEY. Reproduction incurs model charges. Use a fresh temporary directory for the benchmark world and trial logs.

```sh
export KUEBIKO="$PWD"
shasum -a 256 -c bench/v3.sha256
npm ci
uv tool install harbor==0.27.0
export PATH="$(uv tool dir --bin):$PATH"
cd "$(mktemp -d)"
git clone https://github.com/traceroot-ai/personal-agent-bench.git world
git -C world checkout --detach deb7790fd86ebe93ec8b0a83ab65f470727988c8
make -C world image
git -C world archive bc9c84b33321985b94bbaec29bdab6544c9f7ae3 tasks | tar -xf -
git -C world archive deb7790fd86ebe93ec8b0a83ab65f470727988c8 tasks-test | tar -xf -
export PYTHONPATH="$KUEBIKO:$PWD/world"
harbor run -p tasks -a bench.adapter:Florence -m openai/gpt-5.4-mini -y -n 5 -k 1 -o jobs --job-name public-v3
python3 "$KUEBIKO/bench/summarize.py" jobs/public-v3
harbor run -p tasks-test -a bench.adapter:Florence -m openai/gpt-5.4-mini -y -n 3 -k 1 -o jobs --job-name test-v3
python3 "$KUEBIKO/bench/summarize.py" jobs/test-v3
```

See the [proposed therapy copay task](proposed-task/README.md) and the [payment reporting bug](BUG.md).
