# Florence and Photon iMessage

## What works on Beta

Florence uses `@photon-ai/api`. With `KUEBIKO_RICH_MESSAGES=1`, she can reply in a thread by setting `parentMessageId` to the verified incoming message ID. [Photon’s reply guide](https://photon.codes/docs/beta/get-started/send-messages) describes the required space, sender and parent IDs.

**Receiving a Tapback.** A paired iMessage tester reacted to an offer to look up a public phone number. On this Beta line the signed webhook delivered a native `like` with the exact `parentMessageId`. The handler recorded webhook provenance. Photon confirmed one matching iMessage answer two seconds later. This test excluded polling and required no manual replay. The reaction authorized only the number lookup. It did not authorize contact with the office, consent or submission.

The [decision handler](lib/adapters/tapback.ts) matches the signed paired person, parent provider ID, current question, timing and unused reaction before acting. Free reviews, recipient-specific email drafts and tightly scoped callback proposals are checked separately. Their end-to-end reaction tests use synthetic providers. The [poll fallback](lib/adapters/tapback-poll.ts) checks only eligible prompts and shares the claim with the webhook. Casual likes are left alone. Typed emoji and a native reaction carry different evidence.

**Sending a Tapback.** [Photon’s Beta iMessage guide](https://photon.codes/docs/beta/messaging/imessage) reserves native Tapbacks for Stable. The generic SDK reaction type alone cannot establish outbound support. By default, `sendPhotonReaction` returns `unsupported` without contacting Photon. A threaded text acknowledgment appears as a separate message.

## Obtaining Stable for outbound Tapbacks

1. Sign in to the [Stable dashboard](https://app.photon.codes/) and open a project. In **Settings**, locate `PROJECT_ID` and `SECRET_KEY`. The [Spectrum quickstart](https://photon.codes/docs/spectrum-ts/getting-started) maps these to `SPECTRUM_PROJECT_ID` and `SPECTRUM_PROJECT_SECRET`. Keep the values in a secret manager and leave Florence’s Beta settings intact.
2. Confirm the project has a managed iMessage line. [Spectrum Cloud routing](https://photon.codes/docs/spectrum-ts/providers/imessage/connection-and-routing) supports direct messages on shared and dedicated lines. If keeping a specific number matters, confirm availability with Photon before switching.
3. Have the integrator add a separate cloud iMessage adapter using `spectrum-ts`. This checkout does not activate Stable by setting those variables. If using native [Spectrum webhooks](https://photon.codes/docs/spectrum-ts/webhooks), configure their own signing secret as `SPECTRUM_WEBHOOK_SECRET` and verify each raw delivery with Spectrum’s verifier. Keep the Beta endpoint separate.
4. Pair a test phone on the Stable line. Bind each reaction to the original verified Spectrum message in that direct conversation. [Photon’s Tapback guide](https://photon.codes/docs/spectrum-ts/providers/imessage/messaging-features/tapback-reactions) shows how the cloud provider maps emoji aliases through `message.react()`. Do not assume Beta IDs identify Stable messages.

Before rollout, verify a native reaction on a consenting test phone, then replay the fixture offline to confirm only one attempt. Keep automatic retries disabled and treat missing receipts or timeouts as unconfirmed. Never retry an uncertain send on the other platform.
