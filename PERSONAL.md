# Florence on a personal phone

One owner can use a paired private iMessage conversation or the protected web chat. The server needs to stay awake, with the HTTPS webhook reachable and one Node process using durable private storage. This pilot has no multi-family separation. Use test records for the clinic. Avoid sensitive medical records, identity documents, account secrets and private sign-in links.

## Talk normally

- “I prefer mornings. What should we do in Oakland if it rains?” Florence can answer directly or research current options. Planning a budget does not authorize spending.
- “Book an appointment” needs a provider. Name a configured calendar and a day and time, or share a public link. The free Cal.com tool verifies the event and slot again when you confirm the preview on the paired phone. Check “My bookings” for saved receipts. The provider is authoritative for later changes.
- “Submit this survey with first name Sky and favorite color teal” plus a public form link lets Florence inspect controls in a fresh browser. If a required value is missing she asks in chat. Ask a side question, then return to the form with “Use teal”. A request to fill alone closes the temporary browser without sending. A sign-in, consent requirement or uncertain price can stop the task. Check an uncertain result with the site before trying again.
- “Remind me in 20 minutes to pack the forms” schedules one message. “What are my tasks?” checks the private list. Follow-ups can also flag unfinished drafts, unanswered questions, outstanding tasks, unconfirmed requests and upcoming meetings. A reminder never resubmits a form or sends a draft.
- “Email Sam saying I’m running late” drafts for an operator-configured contact. Review the recipient and use the one-time instruction on the same phone. Optional direct mail requires an explicit send request with the address and wording. Primitive may restrict who can receive mail. Check “Did Sam reply?” on the phone. A mail acceptance is distinct from delivery.

## Background context

Florence uses recent conversation on the same channel and limited preferences such as interests, times and outing budgets. Corrections update the working context. “Forget my preferences” removes saved preferences and cuts off earlier history for planning. It does not delete the underlying chat ledger. Contact details are separate, accessible through the protected contact settings page. Follow-ups default to quiet hours of 9 PM through 9 AM Pacific, at most two a day, spaced at least two hours apart. Say “Pause follow-ups”, “Snooze follow-ups for 2 hours” or “Quiet hours 10 pm to 8 am”. Explicit numbered reminders run independently.

## Operator setup

1. Follow the [project setup](README.md) with a dedicated private data directory and a strong app token. Check the paired line, webhook and inbox with the doctor command. Use a private production server, keep .env out of source control, and restrict local files to the host account.
2. Enable KUEBIKO_AUTONOMY=1 with OPENAI_API_KEY for ordinary conversation. KUEBIKO_WEB_SEARCH=1 permits public queries, shared with site discovery. Questions and limited context go to the configured model provider. Results can be incomplete. Check cited sources.
3. Set KUEBIKO_REMINDERS=1 on one long-running live Photon server. A ten-second timer claims a reminder before sending. Ambiguous delivery remains unconfirmed. Run `npm run verify:reminder` for a read-only check of a direct timed request.
4. KUEBIKO_WEB_TASKS=1 needs a Notte API key and smolvm. An isolated guest receives the goal, bounded observations, field references and user answers. The host manages the Notte connection, checks each action, substitutes eligible saved details only for configured destinations, claims a single final click, and inspects the next page for a receipt. Set KUEBIKO_SITES to a JSON map of trusted site names to exact public HTTPS URLs. Discovery asks you to review a proposed site first. Use only sites you trust. Same-origin checks and a limited set of controls cannot guarantee the behavior of every site.
5. Set KUEBIKO_SCHEDULES to a JSON map such as `{"Coach":"example-coach/intro"}` for public availability. A single KUEBIKO_CAL_EVENT object may specify alias, username, slug, numeric eventTypeId, attendeeName, attendeeEmail and free set to true. Do not switch providers on an existing private ledger. Only supported free events can be reserved. A last-second provider change is possible between checking the price and submitting.
6. See [email setup](EMAIL.md) for Primitive credentials and the signed webhook. KUEBIKO_CONTACTS maps trusted names to addresses. KUEBIKO_DIRECT_EMAIL=1 enables sending to a literal address from a fresh signed paired message. The test inbox is separate. Restart after configuration changes.

## Evidence

The test clinic has reproducible approval, receipt, trace and learning checks. Personal tools report receipts or uncertainty separately. Personal planner traces contain operation names and usage counts. The public browser works on a subset of forms and cannot complete arbitrary logins or consent decisions. The same five providers do not run on every request. For example, a reminder uses Photon and the local scheduler, while a public form can use smol, Notte and traceroot without email.
