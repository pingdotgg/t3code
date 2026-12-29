# Personal Slack (through TruSphere)

Connect your Slack account in **Settings → Integrations → Slack** so your own personal bots can read your DMs, group DMs, channels, threads, and mentions, and send replies when you ask in a live chat.

The Hub never holds a Slack token or registers its own Slack app. Sign-in and every Slack request go through your TruSphere server using TruSphere's shared Slack app.

## Prerequisites

- Sign in to Ping and connect your environment to TruSphere in **Settings → Ping**.
- Your TruSphere user must have a linked Slack account and the personal Slack pilot flag enabled.

## Connecting and disconnecting

1. Open **Settings → Integrations → Slack** (on web, desktop, or mobile).
2. Choose **Connect Slack** and complete the TruSphere browser sign-in to authorize your Slack account.
3. Return to The Hub to see your connected account and granted capabilities (reads, search & mentions, and confirmed live sends).
4. Choose **Disconnect** at any time to immediately disable local access, turn off every routine switch, and revoke the token at Slack.

## Scheduled routines

By default, scheduled routines (such as Inbox Triage) cannot read Slack. Under **Routine Slack access**, turn on the switch for each personal bot whose routines should read your Slack.

- Only your own personal bots can be enabled—never team bots, other people's bots, or subagents.
- Routines are strictly read-only and can never send Slack messages; they draft replies for you instead.
- Ordinary scheduled tasks and webhooks that you create in a bot's chat also run as automated (routine) turns rather than as you in person: they read Slack only when that bot's routine switch is on, can never send Slack messages, and do not carry your live in-person standing to other bots.
- Disconnecting Slack turns every routine switch off.

## Sending messages

In a live chat turn with your personal bot, you can ask it to post a message or reply in a thread. The Hub always asks you to confirm the destination and full message text before posting as you, and passes an idempotency key so retries cannot double-post.

## Privacy and sharing

Personal Slack tools never run in threads shared with guests or over Team Relay (Ping), and any thread (or fork or moved copy of a thread) that reads personal Slack messages cannot be shared with a guest or over Team Relay later.
