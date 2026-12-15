# Florence phone host

Two paired iMessage conversations share one Photon destination on a persistent smol cloud machine. The local development checkout can stay offline. Each conversation has one active writer and one reminder timer. The cloud ledgers become authoritative at cutover.

## Check an existing deployment

The management client takes a host-side `SMOL_CLOUD_TOKEN` and a `FLORENCE_CLOUD_TARGET` file path. The private JSON file contains the existing machine's `id`, `name` and HTTPS `origin` without a trailing slash. Keep this file and the CLI session outside the repository. Never send the management credential into the VM.

```sh
node ops/phone-cloud.mjs status
node ops/phone-cloud.mjs recover
```

Use `status` first. It leaves a stopped VM alone. On a running VM it checks HTTPS health, denial of unsigned POSTs, absence of the private APIs and the detached monitor. A missing monitor gives a nonzero exit even when both listeners are online. The probes contain no phone numbers or user messages. They do count as traffic, so use only machine metadata during idle tests.

Use `recover` after an unexpected stop. It verifies the configured machine, starts it if stopped, checks the original address and looks up the monitor job. If that job is missing, recovery starts it once. Neither command provisions a replacement VM, replays a message or alters a provider destination. A healthy listener by itself cannot verify phone delivery. For a handset check, match a fresh inbound message with the corresponding reply and provider delivery receipt.

## What stays online

| Component | Responsibility |
| --- | --- |
| Gateway | Only port 8080 is published. The exact paths are GET `/healthz`, POST `/api/photon/webhook` and POST `/api/primitive/webhook`. All other paths return 404. |
| Owner | Next listens on loopback port 3212. It verifies the original signed body and routes the assigned test conversation before processing owner commands. Google access, if present in a private build, remains bound to the owner pairing. |
| Tester | A separate Linux user runs `scripts/tester.ts` with a private synthetic ledger. The process verifies the signature and assignment independently. It receives no owner mail settings, app token, pairing code or Google grant. |
| Supervisor | Restarts each worker independently, checks the two stored pairings and publishes a short-lived readiness file. The gateway needs that file and two healthy listeners before reporting success. |
| Health job | A third unprivileged user checks the public address every five minutes. A failed check shortens the interval to one minute. The job records only time, health and consecutive failures. A standby in the boot supervisor checks the same URL if the primary falls behind. |

The phone service shares the provider project and model billing. Search attempts share a directory of empty daily reservation files. The two ledgers, home directories and temporary directories remain separate. Keep email and iMessage delivery simulated on old development copies. Do not run the seed or old pairing commands on live data.

## Host layout

Build under Linux with Node 24, `npm ci --include=dev` and `npm run build` before installing secrets. The tester needs `tsx` at runtime. Install Chromium, fonts and ffmpeg to support PDFs and audio. The phone host excludes the web dashboard, local nested-VM browser jobs and Mac-specific media conversion. Public source omits private account integrations.

* Install the root-owned app at `/opt/florence/app` without a dotenv file or data directory. Place `phone-supervisor.mjs`, `phone-watch.mjs`, `phone-gateway.mjs` and executable `start` under `/opt/florence`. Store only the verified public origin in `/opt/florence/origin`.
* Use root-owned mode 0600 environment maps at `/etc/florence/{owner,tester}.json` under a mode 0700 directory. The controller checks the shared Photon project, webhook key and assignment. Set `FLORENCE_SINCE_MS` on the owner to the cutover timestamp. Each profile's `FLORENCE_PROFILE_DIGEST` binds the project, space, person, sender and live mode. Preserve the service's encrypted grant and separate private config on an owner-only migration.
* Use a root-owned mode 0711 `/var/lib/florence` and mode 0700 subdirectories `tester` (UID 10001), `owner` (10002) and `watch` (10003). The profiles need their own `data/db.json`, `home` and `tmp`. The tester also needs its root-owned `tester-only` marker and a physical read-only `app` tree. Both profiles must share a filesystem so the supervisor can link the private socket. Only `data/research` may point to the shared quota directory.
* Keep configuration, records and source outside temporary storage and `/workspace`. Use durable storage, no TTL, `autoStopSeconds: 0` and the configured boot command. Confirm the service is healthy and the app token is set before publishing. Check both webhook hosts and exact paths after switching the existing destinations in place. Retain each provider's signing secret and endpoint ID.

## Idle policy and recovery

The [smol lifecycle guide](https://smolmachines.com/docs/cloud/lifecycle-storage-networking) describes a zero timeout as always on. We observed a 30-minute effective idle deadline even with that setting. Check the returned deadline and machine events. The [smol jobs API](https://smolmachines.com/docs/cloud/api-reference) keeps a VM active while a detached job runs. A full VM stop ends that job. The boot standby continues health probes, and `recover` restores the tracked job. Keep adequate account credit.

For planned offline maintenance, quiesce both writers and check pending approvals, reminders and recent media first. Wait for a fresh recovery timestamp and a clear recovery error before starting again. An immediate restart can interrupt export. A recovery point is a point-in-time copy. Reconcile changes since that point before replaying any side effect. Preserve a separate protected backup and keep all profiles, tokens, logs and identifiers out of Git.

Run `npm run test:phone-host` for offline gateway, process, lifecycle and recovery tests.
