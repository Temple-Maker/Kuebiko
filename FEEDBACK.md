# Reviewing a synthetic Florence request

Finish a payment, dispute, booking or form in the demo account. A declined request also gives Florence an outcome to inspect. Send one message at a time in the demo chat or through the paired Photon conversation.

| Message | Effect |
| --- | --- |
| `feedback: helpful` or `feedback: not helpful` | Rate the last finished request. Ratings leave the planner unchanged. |
| `feedback: group safe fills` | Allow the planner to fill independent fields on the same page together. |
| `correction: read fields one by one` | Recheck between fields, including when an earlier automatic lesson suggested grouping. |
| `please keep updates short` or `give detailed updates` | Choose the amount of progress detail. Approval and confirmation still apply. |
| `how did you improve?` | Inspect the last outcome, current preferences and any comparable page-read counts. |

The last finished request for the synthetic user `me` determines the scope. A change to bookings leaves payments alone. The latest field preference and the latest update preference both apply to the next request of that type. The two clinic form types share their preferences. Unrecognized corrections cannot modify a payee, amount, approval, portal, request or prompt. The module never turns free text into a planner lesson.

## Verify the result

1. Run `npm test -- tests/feedback.test.ts` for a local check. The tests mock trace reads and use the installed traceroot SDK's local evaluation transport.
2. After a pilot request, inspect `<DATA_DIR>/feedback/<run-id>.outcome.json`. The host and worker share this directory. The evaluator rereads the saved run and checks the event sequence, one matching and consumed approval within its validity window and the final confirmation against the receipt. Care requests also require the approved request digest and matching slot. A stop before submission gets a separate flag. A consumed approval with no receipt remains unverified.
3. Look for the matching `*.rating.json` after a feedback message. The small `*-fields.json` and `*-updates.json` files hold the current choices. The next browser run records a `preference` event when it applies a choice. To compare two completed payments, use the existing new-demo flow between them. Page reads count recorded `observe` steps. Comparisons require the same chore, care type, browser mode and model-use setting. A change in counts alone cannot establish the cause.
4. With tracing enabled and a real source trace ID, inspect **Florence outcome** and **Florence user feedback** in traceroot Evals. The two evaluations use the same one-case dataset for that source trace. Look for the original ID in the case input and provenance. The SDK generates a separate evaluation trace. The local JSON retains the evaluation run ID when returned.

The worker checks the [original trace](https://traceroot.ai/docs/api-reference/traces/get-trace.md) against local milestones after flushing. A missing read sets `traceRead` to false and leaves `traceMatches` absent. A disagreement is reported separately from the local checks. The [SDK evaluation](https://traceroot.ai/docs/evals/running-evals.md) receives a source trace ID, numeric counts, booleans and fixed preference codes. It can also attach Git and CI metadata. The feedback module excludes names, notes, chat text, receipts and span payloads from its reports. Normal chat history and original trace collection have their own retention settings. Use only synthetic data.

Publication is `local` when tracing is disabled or the source trace ID is unavailable. A report stays `pending` while publishing, moves to `uploaded` after SDK acknowledgment, or becomes `unconfirmed` on an error. A pending or unconfirmed report is no reason to repeat a submission. A host shutdown can interrupt an in-flight upload. Local records and preferences remain in place.

## Read the checks in Activity

Each completed request shows whether its approval and receipt matched. Open the verified trace link with project access. A local review, an unconfirmed upload, a missing trace and a trace disagreement are distinct outcomes. A missing trace or a partial sequence may be read up to three times while the export is indexed. Florence never repeats a browser submission to repair telemetry.
