# Florence beyond iMessage

**The [web chat](app/page.tsx) works today.** [Telegram](https://photon.codes/docs/beta/get-started/telegram) is the simplest next messaging option. Photon charges no bot connection or message fees. Florence needs a separate Telegram adapter and pairing flow.

## What this project can use

The December 13, 2026 read-only check found only iMessage in [Users](https://photon.codes/docs/beta/api-client/sdk/projects/list-users) and no entries in [Resources](https://photon.codes/docs/beta/api-client/sdk/projects/platforms/list-resources). A second check found one shared iMessage assignment, no voice-capable resources and no voice profiles. [Photon excludes shared lines from incoming calls](https://photon.codes/docs/beta/get-started/voice).

For dial-in calls, [Vapi offers one free US inbound number](https://docs.vapi.ai/free-telephony). [Call time and providers consume credits](https://docs.vapi.ai/billing/pricing-and-success-packages). A separate number could take calls while the current Photon conversation handles private approvals. Caller ID alone would not establish who is speaking. No Vapi number is configured.

[listProjectPlatforms](https://photon.codes/docs/beta/api-client/sdk/projects/platforms/list-project-platforms) returns the same catalog for all projects. It listed `imessage`, `sms`, `telegram`, `voice`, `whatsapp_business`, `whatsapp_personal` and `email`. Connection and delivery need separate checks.

Florence’s [signed webhook](app/api/photon/webhook/route.ts) and [adapter](lib/adapters/photon.ts) pin one human and sender in a private iMessage conversation. The [optional features](PERSONAL.md#documents-and-media) include threads, media, incoming likes, source links and PDF attachments. [Direct reservation approvals](lib/personal/reservation.ts) require the paired channel. Other entries below describe Photon’s available surfaces and setup requirements.

## Photon Beta channels

| Beta channel | How it works | Setup and limits |
| --- | --- | --- |
| [Telegram](https://photon.codes/docs/beta/get-started/telegram) | People message the bot first. Replies are private only. | A project member with a Telegram account can use Photon’s bot manager without a BotFather token or purchased number. |
| [Email](https://photon.codes/docs/beta/get-started/email) | A verified domain, separate from [Primitive](lib/adapters/primitive.ts). | Use an unused subdomain. Verify DKIM, SPF and MX records. Changing existing MX records can divert mail. |
| [SMS and MMS](https://photon.codes/docs/beta/get-started/sms) | Requires an eligible SMS sender. Florence has no SMS fallback for iMessage. | Check carrier activation and US outbound 10DLC approval. [Short codes are unsupported](https://photon.codes/docs/beta/messaging/sms). |
| [Voice calls](https://photon.codes/docs/beta/get-started/voice) | A SIP profile routes calls to a voice agent. Voice notes use messaging. | Check **Voice → Lines** for an eligible SMS or dedicated iMessage number. Shared lines cannot take calls. Outbound calling needs separate setup. |
| [WhatsApp Business](https://photon.codes/docs/beta/messaging/whatsapp-business) | Connect a Photon SMS number only through Photon and Meta. | Photon forbids registering its iMessage numbers for Business anywhere. A card is normally required and Meta fees may apply. |
| [Personal WhatsApp](https://photon.codes/docs/beta/messaging/whatsapp) | The guide still lists internal testing. | Photon reserves iMessage numbers for personal WhatsApp registration. That reservation grants no early access. |
| [iMessage](https://photon.codes/docs/beta/get-started/imessage) | Shared lines reply to assigned people who text first. Dedicated lines can initiate chats and join groups. | [Verification codes are filtered](https://photon.codes/docs/beta/messaging/imessage), including SMS received on iMessage lines. |

## Stable and Beta differ

Florence uses [Beta 2.0](https://photon.codes/docs/beta/get-started/introduction) with `@photon-ai/api` 0.12.0 and API version `2026-07-01`. Beta documents iMessage text, attachments, voice notes, replies, read receipts and typing indicators. The SDK also models stickers, app cards, location requests, reactions, polls and deletions. [Support varies by platform](https://photon.codes/docs/beta/api-reference/messages/send-a-message).

Photon recommends [Stable 1.0 (Spectrum)](https://photon.codes/docs/spectrum-ts/introduction) for production. It covers iMessage, Telegram, WhatsApp Business, terminal and SIP calls. Photon lists [tapbacks, polls and effects](https://photon.codes/docs/spectrum-ts/providers/imessage/messaging-features) as Stable-only iMessage features.

## First text on a shared line

Set `KUEBIKO_WELCOME=1` on the signed webhook server to enable Florence's introduction. The project needs read access to [iMessage assignments](https://photon.codes/docs/beta/get-started/imessage) and permission to upload attachments and send messages. On a qualifying first text, Florence introduces herself and sends `Florence.vcf` as a standalone attachment. Tap the file in Messages to save the name, flower photo and assigned agent number. [Native profile sharing](https://photon.codes/docs/beta/messaging/imessage) requires a dedicated line.

Florence matches the signed direct conversation, both handles and the incoming receipt time against the active assignment's first opt-in. A new assignment can receive the welcome without gaining access to a paired household. A paired person's first task continues normally. Replies in threads, media, reactions, stale events and opt-out commands do not trigger an introduction.

Existing users can text **Send me your contact card** as a new message. Each fresh request gets its own card without another introduction. If Photon explicitly rejects the file, Florence explains how to save the number. An uncertain send is never retried automatically.

Keep `DATA_DIR/phone-welcome` with the live ledger across releases. It stores hashed claims and delivery outcomes separately from conversation history. Provider acceptance alone does not confirm delivery to the phone.

## When Messages shows Read

Florence requests a [read receipt](https://photon.codes/docs/beta/messaging/imessage) as soon as she accepts a fresh signed text, shared pin, voice note or document from the paired conversation. This signals that she received it. Any approval, submission or confirmation has its own evidence.

Photon marks the conversation as read, so a message arriving at the same time may also be covered. A receipt request can time out or be accepted without appearing on the phone. The host waits up to 1.5 seconds, makes no retry, and continues with the answer even on failure. Set `KUEBIKO_READ_RECEIPTS=0` to disable it.

## A first test without a purchase

1. Build and test Telegram routing locally with a signed fixture. Pin the bot, person and private chat independently. Preserve the iMessage approval boundary.
2. When ready to connect, open **Telegram → Connect a bot** in Photon. Create the bot, have the tester start a private chat, then verify Inbox, the signed event and reply delivery.
3. Check [plan allowances](https://photon.codes/docs/beta/plans-and-billing/plans) before trying other channels. Free includes one email domain. Email, SMS and voice usage are billed separately.

Follow [Photon’s terms](https://photon.codes/terms-of-services). Document required consent, honor opt-outs and disclose automation where required. Keep clinic examples synthetic. Exclude regulated health information, payment card data and government IDs.
