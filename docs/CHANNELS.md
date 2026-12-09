# IM Channels

nova supports seven IM platforms. Each enabled channel is bound to one durable
nova conversation inside one account's shard. The first person who messages an
enabled channel becomes its owner; later messages from other accounts are
rejected. Because channel config lives under the shard's own `channels/`
directory, two accounts can run the same platform without seeing each other's
messages.

All channel state lives under `data/channels/`:

| File | Purpose |
| --- | --- |
| `channels.json` | Per-channel config, including secrets and `enabled` |
| `state.json` | Channel-to-conversation bindings |
| `wechat-auth.json` | WeChat iLink token and bot id after QR onboarding |
| `wechat-state.json` | WeChat long-poll cursor |
| `whatsapp-auth/` | WhatsApp Baileys multi-file auth state |
| `qq-reply-contexts.json` | QQ passive-reply window per chat (5 minutes, survives restart) |

Secret fields are masked as `***` in API responses. Do not commit `data/`.

Each channel has its own owner binding, stored in the `owners` map inside
`channels.json`. Binding Telegram does not bind Feishu: the same person can use
the agent from several platforms whose native sender ids are unrelated. Set a
channel's `ownerId` field before first use to choose its owner explicitly;
clearing it unbinds that channel and the next sender becomes the owner.
Legacy top-level `ownerId` values from nova 1.x are ignored.

## Operating notes

- Channels are disabled by default. Enable one at a time and verify it before
  enabling the next.
- A channel that is enabled without valid credentials reports `error` and does
  not affect the other channels.
- Replies are split at paragraph, line, and word boundaries. Multi-part replies
  are prefixed with `(1/3)`, `(2/3)`, and so on.
- Inbound messages are deduplicated for 30 minutes by channel and message id.
- Inbound messages are rate limited per chat with a small burst (6) and a
  sustained refill (20 per minute). A chat that floods gets one notice per ten
  minutes and its extra messages are dropped before they reach the model.
- Inbound files are saved under `workspace/inbox/<channel>/<message id>/` and
  listed in the prompt, so the agent can open them with its normal file tools.
  Files the agent writes to `workspace/outbox/` are delivered back to the chat
  and then moved to `outbox/sent/`. Both directions are capped at 20 MB and five
  files per message.
- Attachment support by channel: Telegram, Discord, Feishu, DingTalk, QQ, and
  WhatsApp handle files in both directions. WeChat (iLink) is text-only because
  its media upload contract is not publicly documented; a media message is
  reduced to its caption instead of being guessed at.
- A channel is bound to one conversation, so all of its messages share context.
  The web client and the IM channel do not share a transcript, but they do share
  long-term memory.

## Feishu / Lark

Create a custom app in the Feishu open platform, enable the bot capability, and
subscribe to `im.message.receive_v1`. Use the app id and app secret. nova uses
the WebSocket long-connection mode, so no public callback URL is required.

Fields: `appId`, `appSecret`, optional `verificationToken`, optional `encryptKey`.

Images, audio, video, and documents are downloaded through `messageResource`
and uploaded back through the IM image and file endpoints. Images over 10 MB are
sent as files, which is the platform's own limit.

## Telegram

Create a bot with BotFather and paste the token. Long polling is used, so no
webhook is required. Set `proxyUrl` if Telegram is unreachable on your network.

Fields: `botToken`, optional `proxyUrl`.

## Discord

Create an application, add a bot, enable the Message Content intent, and invite
it to your server. By default the bot answers direct messages and only responds
to guild messages that mention it.

Fields: `botToken`, `respondToMentionsOnly`, optional comma-separated
`channelIds`.

## DingTalk

Create an enterprise internal robot and enable Stream Mode. nova registers the
`/v1.0/im/bot/messages/get` callback, acknowledges each event immediately, and
replies through the session webhook or the persistent robot APIs.

Fields: `clientId`, `clientSecret`, optional `robotCode`.

## QQ

Create a QQ bot in the QQ open platform, then use the Bot API v2 gateway. nova
identifies with the public-message intent, handles `C2C_MESSAGE_CREATE` and
`GROUP_AT_MESSAGE_CREATE`, and resumes its session after reconnects.

QQ only accepts a passive reply within five minutes of the inbound message, and
only a limited number of replies per `msg_id`. nova records the last message id
and reply sequence per chat in `qq-reply-contexts.json`, so a restart inside that
window does not lose the ability to answer. After the window expires the send
fails with an explicit error instead of a silent drop.

Fields: `appId`, `clientSecret`, optional `sandbox`.

Media messages carry a download code that nova exchanges for a short-lived URL.
Outbound files are uploaded to DingTalk media storage and then sent as a picture
or file robot message.

## WeChat (Tencent iLink)

Leave `botToken` and `ilinkBotId` empty and click QR in the channel drawer. Scan
the code with WeChat; nova stores the resulting token and bot id and starts
long polling. iLink sessions expire; when that happens the channel reports an
error and you scan again.

Fields: `botToken`, `ilinkBotId`, optional `baseUrl`, optional `cdnBaseUrl`,
advanced `getUpdatesBuf`.

## WhatsApp

nova uses Baileys, an unofficial WhatsApp Web client. Scanning the QR code
links your number. **Your number may be banned.** Use a dedicated number.

The auth state is kept in `data/channels/whatsapp-auth/`. Delete that folder to
log out.

The adapter ignores history-sync events (only live `notify` events reach the
agent), keeps the browser identity stable, and reconnects with exponential
backoff plus jitter. It does not mark the linked phone as online.

There is no Facebook Messenger adapter. "Facebook" in this context means
WhatsApp, which Meta owns.

## Approvals from the chat

A channel message that is exactly `y`, `yes`, `允许` or `同意` answers the oldest
pending approval for that conversation; `n`, `no`, `拒绝` or `不同意` denies it.
The web UI is richer (once / session / always), but a phone should not be locked
out of the one decision a channel turn is waiting on.

## Test send

Every channel card has a test-send field. Paste a chat id you have already
messaged from and nova sends `nova test message`. Most platforms require the
chat to have messaged the bot first; proactive sends fail with a clear error.

Test send starts a stopped or errored adapter first and refuses to run on a
disabled channel, so a test result always reflects a real send path rather than
a stale connection.

## Verified vs unverified

The adapters are written against each platform's documented protocol and
typecheck, but no live credentials were available in this environment. Treat
Feishu, Telegram, and Discord as the lowest-risk first integrations; DingTalk,
QQ, WeChat, and WhatsApp each need one live round-trip before you rely on them.
