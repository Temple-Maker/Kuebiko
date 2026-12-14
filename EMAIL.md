# Email with Florence

## Personal email on the paired phone

Personal mail starts with a preview showing the exact recipient, subject and body. Check the details. Answer “yes” or “send it” within five minutes, or tap the native thumbs-up reaction on the current preview when reactions are enabled. “No” discards it. A typed emoji cannot approve a draft. An unrelated question, expired preview, changed recipient or reply to the wrong message can invalidate approval.

| Try this with fictional details | What happens |
| --- | --- |
| “Who can you email?” | Lists names in the configured contact book. |
| “Email Sam saying I am running late.” or “Email Sam: I am running late.” | Previews a message to the saved Sam. “Send email to Sam saying I am running late.” works too. |
| “Email sam@example.org: I am running late.” or “Send email to sam@example.org saying I am running late.” | Previews mail to one literal address when direct email is enabled. Even an explicit send request needs a separate approval. |
| “Send the draft to sam@example.org” | Previews the matching recent chat draft. Fill any missing details first. |
| “Check my contact inbox” or “Read the latest email from Sam” | Shows short excerpts from authenticated messages from configured contacts. Links are hidden. |

The [personal setup](PERSONAL.md) uses a paired phone, a managed Primitive sender, and either saved contacts in `KUEBIKO_CONTACTS` or `KUEBIKO_DIRECT_EMAIL=1` for one-off addresses. Direct mail supports plain text up to 1,000 characters. Keep links, attachments, sensitive records, credentials, payment details and additional recipients out of it. Primitive can block recipients. Only a delivery confirmation establishes delivery. Florence does not automatically retry an uncertain send. Ask for “email status” to inspect the separate **test inbox**.

## Booking confirmations and calendar files

“Email my booking confirmation” and “Export my appointment” use saved receipts. When both a real Cal.com receipt and a Bright Steps test receipt exist, choose “Cal.com” or “Bright Steps” in the next reply. If there are several upcoming Cal.com appointments, choose the displayed number. You can also say “Email my Cal.com booking confirmation” or “Export my Bright Steps appointment.”

- For Cal.com, the paired phone previews a summary for the configured attendee address when direct email is enabled. Check the address carefully, especially for older receipts. New reservations also check the address against the original booking. The summary omits the provider’s private identifier.
- “Email my Bright Steps booking confirmation” previews the latest verified test appointment for the dedicated test inbox, even when a Cal.com booking is also on file.
- “Add my appointment to my calendar” gives you a private `.ics` file. Open the link in a browser signed in to Florence, then import the event. The file includes a duration only when recorded. Florence cannot sync later changes, cancel or reschedule a confirmed booking. Use the provider’s original confirmation for changes.

## Try the dedicated test inbox

Use made-up details throughout this test. The dedicated inbox sends only to itself. In the web chat, try “Draft an email to my test inbox saying Please confirm the visit.” Check the preview, then type exactly `send email` in lowercase or `discard email` to cancel. A web reply of “yes” does not send this draft. Both actions require the displayed preview to be the current one. After an interruption or a stale reply, type `email status` to review the pending draft again. This keeps the original five-minute expiry.

| Example | What to check |
| --- | --- |
| What’s in my inbox? | The transport label, count and four most recent subjects. An empty inbox is valid. |
| Read email 1 | Sender, date, subject and a quoted preview of the most recent arrival. Numbers change as mail arrives. |
| Read the email about speech | The most recent subject matching “speech”, if present. |
| Draft an email to my test inbox asking when the next appointment is available. | Check the recipient, subject and full proposed question. Nothing goes out yet. |
| Email status | Check the pending text or the last submission outcome. |
| cancel email | Discard the draft if the wording needs a change. |
| Draft an email saying Thursday at 4 works for us. | Review your own wording. A draft accepts up to 400 characters on one line. |
| Approve a preview | On the paired phone, answer naturally or like the specific current preview. The web and mock test path accepts `send email` from the same chat within five minutes. |
| Read email 1 | In local mode the message appears immediately. In Primitive mode it appears after a verified inbound webhook. |

Only one test draft can be open. A new request cannot silently replace it. A phone confirmation must follow the matching preview in the same conversation. A changed mailbox address, delivery mode, stale question, or unrelated approval invalidates a short reply. Declining the draft leaves mail unsent.

## Local delivery

With no Primitive key or with `PRIMITIVE_MOCK=1`, a confirmed note is delivered locally into a persistent inbox. No SMTP or Primitive call is made. Local mode uses a configured managed address when present and otherwise labels the inbox `pilot@kuebiko.example`. If the synthetic family has already been seeded, the local inbox also lists the fixtures actually ingested. New notes work without a seed.

The mailbox file lives at `DATA_DIR/mailbox.json`. It contains test messages, a pending draft where applicable and the last submission status. Writes use a directory lock and atomic replacement with file mode 0600. The transcript in the main app can also contain previews and drafts. Keep the whole data directory private and use a different directory per pilot. Local files are plain text.

## Dedicated Primitive delivery

1. Use a separate test workspace with one dedicated address on its [managed Primitive subdomain](https://docs.primitive.dev/docs/quickstart). Do not forward real mail to it.
2. Subscribe its webhook endpoint to `email.received` at the running app’s public HTTPS address plus `/api/primitive/webhook`. Set `PRIMITIVE_WEBHOOK_SECRET` to the complete signing secret for that endpoint, including its prefix if present. The route checks the [signature over the raw request](https://docs.primitive.dev/docs/signature-verification) before reading JSON. The timestamp must be within five minutes.
3. In the same test workspace open [Settings → Credentials → API keys](https://www.primitive.dev/app/settings/credentials?filter=api-keys) and create a test key. Supply `PRIMITIVE_API_KEY`, `PRIMITIVE_FROM` and `PRIMITIVE_WEBHOOK_SECRET` through the app’s private environment. Use the full address for `PRIMITIVE_FROM`. Turn off `PRIMITIVE_MOCK` and restart the server. A key without a valid managed address or webhook secret leaves sending disabled.
4. Review a fresh draft. Confirm that the label says **Primitive** and the displayed address is the dedicated inbox before using the confirmation text. The adapter sets both sender and recipient from this one setting. It ignores `NOTIFY_EMAIL` and cannot use an address from chat, a message, or a reply header.
5. Check both “email status” and the inbox. The [send endpoint](https://docs.primitive.dev/docs/sending) accepts a per-draft idempotency key and a bounded wait for the delivery result. An accepted submission can still be pending. A timeout or interrupted send can have an unknown result. Check the test workspace before creating a replacement. Florence consumes the draft before dispatch and never resends it automatically.

The [webhook payload](https://docs.primitive.dev/docs/webhook-payload) must include a plain-text body, the configured From address and exactly one matching SMTP recipient. Managed mode requires an authenticated sender verdict or, if absent, a passing DMARC result. HTML-only mail, attachments, outside senders and unrelated events are ignored. Repeated email IDs are deduplicated. Link previews are suppressed for common web URLs. Only exact synthetic seed envelopes can update family facts. Free-form messages stay out of model prompts and can never authorize an action.

## Check the latest managed delivery

After confirming one synthetic draft, run the [read-only checker](scripts/verify-mail.ts) from the project root. Point `DATA_DIR` at the directory the running pilot uses. This example assumes the app uses its default location.

```sh
DATA_DIR="$PWD/.data" node --import tsx scripts/verify-mail.ts
```

The checker reads `db.json` and `mailbox.json` locally. It contacts no service, requires no keys and prints only a status. It compares the latest managed submission’s generated subject and exact reviewed body against a single incoming self-addressed message. For a natural reply or tapback it checks the approving inbound message against the stored digest. Run it before starting another draft.

| Status | Meaning |
| --- | --- |
| `matched` | The stored preview, confirmation and one managed inbox entry agree. This is the only zero exit code. |
| `awaiting_inbound` | No matching subject has arrived. Check the endpoint’s delivery history and verify its current HTTPS URL, `email.received` subscription and signing secret. Run the checker again without resending. |
| `local_only` or `unconfirmed_draft` | The latest action was local or a draft still awaits confirmation. |
| `inbound_mismatch` or `ambiguous_inbound` | The sender or body differed, or more than one message had this subject. Inspect the test workspace before any retry. |
| Other nonzero statuses | The checker lacks a readable, unambiguous submission and chat record. Confirm the pilot’s data directory and submission status. |

Signature verification happens at webhook intake. The stored records omit the original signed bytes, so the checker cannot independently recheck the signature. A match in a fixture run only demonstrates the simulated flow. Use the managed pilot’s own directory for live evidence. Primitive can authenticate self-mail using its [managed sender verdict](https://docs.primitive.dev/docs/webhook-payload) even when DMARC alone does not pass.

### Mac shortcut for the separate API key

After the address and signing secret are present in the ignored `.env`, open [Set Test Email Key.command](Set%20Test%20Email%20Key.command) in Finder or run the following from the checkout. Paste the `prim_` key only at its hidden prompt and press Return. Do not paste a script header into an interactive shell.

```sh
bash 'Set Test Email Key.command'
```

The shortcut refuses to replace a nonempty entry. It writes the file with owner-only permissions and makes no network requests. Restart the app after configuration. Run `npm run doctor` and check that the delivery label in chat says Primitive. A configured key alone cannot verify the route. Use an endpoint-specific secret where possible and check the webhook rules allow the managed address to receive its own mail. The adapter checks the [authenticated sender verdict](https://docs.primitive.dev/docs/webhook-payload), including Primitive’s own proof for managed senders.

## Verify without external delivery

From the project root with dependencies installed, run the isolated fixture tests.

```sh
TRACEROOT_ENABLED=false PHOTON_MOCK=1 PRIMITIVE_MOCK=1 FAMILY_OFFLINE=1 \
  npx vitest run tests/mailbox.test.ts tests/mailbox-photon.test.ts tests/photon.test.ts tests/webhooks.test.ts tests/record.test.ts \
  tests/autonomy-mail.test.ts tests/contacts.test.ts tests/booking-follow-through.test.ts tests/calendar.test.ts
```

These tests use temporary storage and simulate Primitive responses, including delivery failures and timeouts. They do not establish that a live workspace is configured. When tracing is enabled, the [mailbox spans](lib/mailbox/trace.ts) record the operation, mode and outcome. Message content, addresses, credentials and raw provider responses are excluded from these spans.

## Check the original messages

Set `PRIMITIVE_ENDPOINT_ID` to the dedicated endpoint identifier when endpoints share a signing secret. The receiver checks the identifier inside the signed event. For a fresh managed test inbox, run `npm run seed -- --primitive` once, then allow time for the inbound webhooks. Use `DATA_DIR=.data node --import tsx scripts/verify-fixtures.ts` to compare the 12 messages with the saved family record. The checker reads local state only. An earlier local seed can already have created the facts.

For the latest verified clinic booking, ask Florence to email the confirmation. The preview contains the time and reference, omitting names and notes. A new booking, changed receipt or different scenario invalidates the preview. Mailbox events share the booking session ID in traceroot. Check email status to distinguish a signed inbox match from provider delivery.
