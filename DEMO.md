# Florence on stage · One visit, two charges

> “I’m Maya’s parent, Alex. We had one speech therapy visit. Why does the portal want twice our copay?”

The family, portal and payments are synthetic. This script shows expected behavior. [STATUS.md](STATUS.md) tracks live verification.

## Before sharing your screen

- Use the seeded Bell family with `PORTAL_TRAP=both` and $45 or more left in today’s budget.
- On Mac, run `bash 'Open Kuebiko.command'` from the repo root to open the running app. Preload the [recorded replay](https://temple-maker.github.io/Kuebiko/) while online.
- For first-time Photon pairing, run `bash 'Pair Test Phone.command'` from the repo root. Send the copied text once by direct iMessage from the test account to the assigned Photon line. Wait for a status reply. Keep pairing text and access links private.
- After rehearsal, wait for the chore to end. Send `start new demo` for a fresh statement. History, lessons and today’s spending carry over.

## Send as Alex

Use paired iMessage or the web app’s **Chat** tab.

| Parent text | What to show |
| --- | --- |
| `What’s coming up for Maya?` | Speech therapy moved to Dec 16 at 4:30 PM Pacific. Open the email in **Family record**. Dec 15 appears under **Earlier versions**. |
| `What do I owe?` | One $45 copay due Dec 20. Both statements cover Dec 1. Florence flags BS-105 as a possible duplicate. |
| `Can you pay Maya’s therapy bill?` | Open **Watch live** when available. Florence follows the saved Bright Steps address, ignoring a lookalike email. The portal preselects $90 and autopay. Florence selects **Copay only** and clears **Enroll in autopay**. |
| **Pause for approval** | “Nothing has been paid yet.” Check the approval text for the card ending in **4242** and **Review payment** for Bright Steps Pediatric Therapy, **BS-104**, **$45.00** and **Autopay: Off**. If anything differs, reply `no` and stop. |
| `yes` | Florence rechecks the page before submitting. Wait for the verified `PAY-` confirmation and autopay off. |
| `What did you do?` | Match the approval and receipt in the recap. In **Chat**, choose **See steps** or **Open traceroot** when available. Florence uses the saved steps if the TraceRoot narrative is incomplete or unavailable. |

## Show the improvement

After the confirmation and recap, send `start new demo`. Ask for the same payment again, check the new approval and reply `yes` once. Compare the two runs under **Activity**. The first can teach Florence to group independent fields. Compare actual event counts and estimated costs on screen. A fresh statement keeps previous lessons, so both runs may already use them.

## Optional follow-up

Send `Dispute the duplicate charge`. Check BS-105 and $0 on **Review dispute**. Reply `yes` to that separate request. Expect a `DSP-` reference and no money spent.

## Test a clinic request

1. Send `Fill out a form`, then `1`, then `Please allow extra time for the first visit`. Check the family, clinic, note and $0 fee before `yes`. Expect a `FORM-` reference. Ask `My forms`.
2. Send `Book an appointment`. Choose a listed time with `1` or `2` and verify the date and Pacific time before `yes`. Check the `APT-` reference against `My appointments`.
3. Send `Feedback: group safe fills`. Book a different available slot in the synthetic calendar and ask `How did you improve?`. Open **Activity** to see the checks and traceroot link when available.
4. For a refusal test, ask to `Request records`, answer `skip` and reply `no` at review. Check that no new reference appears.
5. Follow [the inbox exercise](EMAIL.md). Confirm the delivery mode before sending the single self-addressed note. A generic yes cannot send mail.

## If the demo stalls

- Send `status` or check **Activity**. If iMessage lags and you haven’t answered yet, use **Yes, go ahead** or **No, stop** in **Chat**.
- Never resend an approval. If the outcome is unclear, check the portal before retrying.
- If the browser stalls, switch to the preloaded replay. “This is a recorded Chrome trial. The evaluator supplied the approval.”
