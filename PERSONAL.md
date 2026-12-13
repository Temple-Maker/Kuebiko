# Florence on a personal phone

One owner can use a paired private iMessage conversation or the protected web chat. The server needs to stay awake, with the HTTPS webhook reachable and one Node process using durable private storage. This pilot has no multi-family separation. Use test records for the clinic. Avoid sensitive medical records, identity documents, account secrets and private sign-in links.

## Talk normally

Florence can ask for just the missing part. If she knows you want to check the laundry and asks when, “in 15 minutes” is enough. An immediate “actually, 20 minutes instead” can move a pending one-time reminder. If you change only the clock time, she keeps the same Pacific date. When several reminders match a cancellation, she asks which one you mean.

Read receipts are on by default for new messages in the paired iMessage conversation. A read receipt means Florence saw the message. Wait for her separate confirmation before relying on a booking or submission.

- “I prefer mornings. What should we do in Oakland if it rains?” Florence can answer directly or research current options. Planning a budget does not authorize spending.
- For a free appointment, give Florence the provider and your preferred time, or ask for openings. You can choose an option in your own words. A configured Cal.com booking shows who will receive your details. A clear answer or 👍 on the current review starts a fresh price and slot check. Florence reports the provider’s result. The provider is authoritative for later changes.
- Share a public form with what you want done. Florence can pause for a missing answer, take a side question and pick the task back up. Asking her to fill a form alone leaves it unsubmitted. Sign-in, required consent, verification or an uncertain price may stop a task. A callback request can have a receipt without a confirmed appointment.
- “Remind me in 20 minutes to pack the forms” schedules one message. “What are my tasks?” checks the private list. Follow-ups can also flag unfinished drafts, unanswered questions, outstanding tasks, unconfirmed requests and upcoming meetings. A reminder never resubmits a form or sends a draft.
- Florence can draft a note in the chat, use a correction to update the greeting and signature, and show the latest version again. Providing a recipient for that draft opens a review of the exact address, subject and body. Only a separate approval can send it. A stale or mismatched reply leaves it unsent.
- A message to a configured contact shows a preview with the address and your words. A short affirmative reply or a thumbs-up on that preview approves only the displayed draft. A negative answer discards it. Optional direct mail requires an explicit send request with the address and wording. Primitive may restrict recipients. Provider acceptance alone cannot prove delivery.

## Background context

Florence uses recent conversation on the same channel and limited preferences such as interests, times and outing budgets. Corrections update working context. Asking her to forget preferences clears saved preferences and cuts off earlier planning history. The original chat ledger remains. Contact details are separate, accessible through the protected contact settings page.

Follow-ups default to quiet hours of 9 PM through 9 AM Pacific, at most two a day, spaced at least two hours apart. You can pause or resume them, change quiet hours and dismiss a recent follow-up in ordinary language. Explicit reminders run independently. For recurring reminders give an interval or a Pacific calendar schedule. You can include a count or stopping time. Florence shows the next occurrence and whether the reminder continues until canceled. A delayed server skips missed occurrences. An uncertain delivery stops a series for review.

## Documents and media

For example, “Can you make a meeting brief? Our club meets Tuesday at 3. Lee will bring supplies. The rain plan is still undecided.” The model selects and organizes numbered statements from your notes. It cannot insert invented prose into a section. A reply about a specific note follows that message. Asking for both notes uses the last two eligible messages. An unknown reference prompts a question. Only recent human notes from the same conversation are eligible. Private media, inbox excerpts and assistant suggestions stay out.

- Set `KUEBIKO_ARTIFACTS=1` with an OpenAI key and local Chrome. The renderer blocks page scripts and network requests, checks the entire layout fits one Letter page and returns a PDF up to 2 MiB. Protected web downloads require the app cookie, expire after 24 hours and retain at most 20 files. Expired files are removed on save or authenticated access. The phone path uploads to Photon once and attaches in the paired conversation. An ambiguous result never triggers an automatic second send. Copies in Messages have their own lifetime.
- `KUEBIKO_MEDIA=1` enables reading up to three items together from the paired phone, with up to 20 attachment messages in a rolling day. PDFs, JPEG, PNG and WebP use an 8 MiB per-item limit. HEIC/HEIF conversion needs macOS. Voice notes support M4A and CAF up to 5 MiB and two minutes. CAF conversion needs FFmpeg. Content goes to the configured model service. It can answer questions and extract dates. File contents and transcripts cannot authorize actions.
- `KUEBIKO_RICH_MESSAGES=1` enables threaded replies and eligible incoming likes. The signed webhook is primary. A bounded fallback checks recent messages while eligible questions are open. Either path can claim the decision only once. Safe public research links can appear separately in Messages, where preview rendering depends on the client. The web chat displays source chips.
- To plan nearby, explicitly share your own location in a message with coordinates or a full Apple or Google Maps link containing coordinates. Only an approximate 0.1° area is kept in memory for at most one hour, until restart or until you ask Florence to forget it. Native live location sharing and background tracking are unavailable.

## Operator setup

1. Follow the [project setup](README.md) with a dedicated private data directory and a strong app token. Check the paired line, webhook and inbox with the doctor command. Use a private production server, keep .env out of source control, and restrict local files to the host account.
2. Enable KUEBIKO_AUTONOMY=1 with OPENAI_API_KEY for ordinary conversation. KUEBIKO_WEB_SEARCH=1 permits public queries, shared with site discovery. Questions and limited context go to the configured model provider. Results can be incomplete. Check cited sources.
3. Set KUEBIKO_REMINDERS=1 on one long-running live Photon server. A ten-second timer claims a reminder before sending. Ambiguous delivery remains unconfirmed. Run `npm run verify:reminder` for a read-only check of a direct timed request.
4. KUEBIKO_WEB_TASKS=1 needs a Notte API key and smolvm. An isolated guest receives the goal, bounded observations, field references and user answers. The host manages the Notte connection, checks each action, substitutes eligible saved details only for configured destinations, claims a single final click, and inspects the next page for a receipt. Set KUEBIKO_SITES to a JSON map of trusted site names to exact public HTTPS URLs. Discovery asks you to review a proposed site first. Use only sites you trust. Same-origin checks and a limited set of controls cannot guarantee the behavior of every site.
5. Set KUEBIKO_SCHEDULES to a JSON map such as `{"Coach":"example-coach/intro"}` for public availability. A single KUEBIKO_CAL_EVENT object may specify alias, username, slug, numeric eventTypeId, attendeeName, attendeeEmail and free set to true. Do not switch providers on an existing private ledger. Only supported free events can be reserved. A last-second provider change is possible between checking the price and submitting.
6. See [email setup](EMAIL.md) for Primitive credentials and the signed webhook. KUEBIKO_CONTACTS maps trusted names to addresses. KUEBIKO_DIRECT_EMAIL=1 enables sending to a literal address from a fresh signed paired message. The test inbox is separate. Restart after configuration changes.

## Evidence

The test clinic has reproducible approval, receipt, trace and learning checks. Personal tools report receipts or uncertainty separately. Personal planner traces contain operation names and usage counts. The public browser works on a subset of forms and cannot complete arbitrary logins or consent decisions. The same five providers do not run on every request. For example, a reminder uses Photon and the local scheduler, while a public form can use smol, Notte and traceroot without email.
