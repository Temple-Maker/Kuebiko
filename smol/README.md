# Run the agent inside a smol machine

[smol machines](https://smolmachines.com/docs) boots a microVM in under a second. Running the agent there gives you two things judges care about:

- **Isolation.** The agent's code runs in its own VM with an egress allowlist. It can reach the APIs it needs and nothing else.
- **Keys never enter the VM.** `smolvm --credential` gives the guest a placeholder; the host swaps in the real key only on HTTPS requests to the matching host. A prompt-injected agent can't leak what it never had.

## Setup (once)

```bash
curl -sSL https://smolmachines.com/install.sh | bash   # macOS (Apple Silicon) or Linux with /dev/kvm
smolvm --version
```

No Apple Silicon or KVM? smol also runs machines in its cloud; see the [docs](https://smolmachines.com/docs). (`run.sh` is only tested locally.)

## Run a chore

Connect the site first on your laptop (`npm run dev`, then "Open the site and log in"), then:

```bash
./smol/run.sh pay-electric-bill
```

What [`run.sh`](run.sh) does:

1. Reads `.env` on the host.
2. Starts an ephemeral `node:24-alpine` VM with:
   - `--allow-host` for npm, Notte, your LLM, and whichever sponsors you configured. Everything else is blocked.
   - `--credential` for every key: `NOTTE_API_KEY`, the LLM key, traceroot, Photon, Primitive.
   - A staged source copy mounted **read-only** at `/src`, copied to `/app` without `.env`, `node_modules` or `.data`.
   - `.data` mounted read-write, so the run shows up in the web app and you can **approve the payment from your phone/laptop** while the agent waits inside the VM. In a terminal you can also answer `y/N` right there.
3. `npm ci`, then `tsx scripts/chore.ts <chore>`.
4. The VM is discarded on exit.

Check what the guest sees:

```bash
smolvm machine run --image node:24-alpine --allow-host api.notte.cc \
  --credential "NOTTE=NOTTE_API_KEY@api.notte.cc" -- sh -c 'echo $NOTTE_API_KEY'
# -> SMOL_PLACEHOLDER_...  (the real key stays on the host)
```

## From a coding agent

The smol MCP server lets Claude Code, Cursor and friends create and drive machines:

```bash
claude mcp add smol -- npx -y smolmachines-mcp
```

Tools include `smol_create`, `smol_exec`, `smol_checkpoint`, `smol_restore` and `smol_delete`. Checkpoint a machine right before the payment step and restore it to replay the end of a run on stage.
