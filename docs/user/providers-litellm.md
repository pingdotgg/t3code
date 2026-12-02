# LiteLLM

HYR Code can run Claude, Codex, and OpenCode through a [LiteLLM](https://docs.litellm.ai)
gateway with the LiteLLM CLI (`lite`). Each harness keeps working as usual, but it signs in
with your gateway's SSO and uses the gateway's models. This lets you, for example, use a
GPT model on the Claude harness.

## Set Up LiteLLM

1. On the machine that runs the HYR Code server, install the LiteLLM CLI 1.102.0 or newer
   and the harnesses you want to use:

   ```sh
   uv tool install 'litellm[cli]'
   ```

2. Set `LITELLM_PROXY_URL` to your gateway URL in your shell profile, for example
   `export LITELLM_PROXY_URL=https://litellm.example.com`. The desktop app reads it from your
   login shell. You can also set it in a provider instance's **Environment variables**.
3. In **Settings > Providers**, choose **Add provider**, pick Claude, Codex, or OpenCode,
   and turn on **Launch through LiteLLM**. The suggested label is, for example,
   **LiteLLM Claude**, and that is the name the model picker shows. To route an existing
   provider instead, such as the built-in Codex or Claude, open it and turn on
   **Launch through LiteLLM**.
4. Choose **Sign in**, then **Open browser**, and finish your gateway's SSO sign-in.

You keep one LiteLLM sign-in per user account on the server. All LiteLLM instances share it,
and signing in or out on one instance applies to all of them. `lite` renews the key
automatically. If your sign-in expires, sign in again.

Claude Code asks `lite` for a fresh key during the session. HYR Code supplies this setting
for LiteLLM Claude sessions and keeps your Claude Code settings files intact.
While the HYR Code server is running with a LiteLLM Claude provider enabled, it also asks
`lite` to renew the sign-in near key expiry, even when no session is open. Each successful
renewal replaces the key and the refresh token.

Codex and OpenCode use the key from the start of the session. After a key renewal or a
change to the gateway's models, HYR Code restarts an idle agent before its next message and
resumes the conversation. If the gateway rejects a key before the agent runs a command or
makes an edit, HYR Code can send your message again once.

If `lite` can no longer renew the key, the provider shows as signed out. Sign in again,
then send your message again.

If you sign in from another device and the final `localhost` page does not load, copy its
full URL and paste it in HYR Code when it asks.

## Models

- **LiteLLM Claude** lists every model the gateway offers.
- **LiteLLM Codex** and **LiteLLM OpenCode** list the models that `lite` syncs into those
  harnesses.

In the model picker and in **Settings > Providers**, a **LiteLLM** label marks each model the
gateway serves. A model without the label comes from the harness's own list. LiteLLM OpenCode
sends those models to their usual provider, not to the gateway.

HYR Code checks the gateway's model list at most once a minute, and **Refresh** in
**Settings > Providers** checks it now. If the gateway removes the model a thread uses, the
model picker marks it unavailable and the next message fails until you select another model.

The gateway translates between model families, so effort and thinking controls might not
apply to every model.

## Cost and Budget

On web and desktop, enable **Usage limits** in **Settings > Appearance > Thread details**
to see **Proxy cost (est.)** after a turn with known gateway rates. The estimate covers the main agent in the loaded turns. It excludes
subagents and background work. A `+` means some loaded turns have no price. Earlier turns
can be included when you load more history. Each priced turn keeps its estimate when rates
change. This is an estimate, not billed spend.

HYR Code reads your budget from the gateway's `/user/info` and rates from `/model/info`, with
the key from your existing `lite` sign-in and `LITELLM_PROXY_URL`. The budget appears in thread
details, **Usage > Limits**, and `/usage-limits`. It is your user budget, so it includes other
clients and keys you use. Refresh the provider to check it now; automatic checks use the
one-minute provider cache. A failed budget check does not block agent turns. Users without a
budget have no budget bar.

### Usage History

**Usage > Cost** and **Usage > Tokens** show the spend and tokens the gateway reports for your
user (`/user/daily/activity`), not local estimates. This includes other clients you send
through the same gateway. HYR Code does not read local transcripts from a LiteLLM instance's
home, so that spend is not counted twice. If a direct (non-LiteLLM) instance shares that home,
its history is skipped too.

- The gateway reports daily totals, so the hourly chart places each day's spend at 12:00 UTC.
- The gateway does not record which harness sent a request. Spend is attributed by model:
  Claude models to LiteLLM Claude, OpenAI models to LiteLLM Codex, and others to LiteLLM
  OpenCode.
- When you are signed out or the gateway cannot be reached, the source shows as failed in
  **Usage** and no LiteLLM spend is shown.

### Spend by Tag

**Usage > Cost** shows spend by request tag from the gateway's `/tag/daily/activity`, limited
to your keys. If the gateway refuses that request or reports no tag spend, HYR Code shows local
estimates at gateway rates for the tags it saved with each turn. The section says which source it
shows. Gateways that sign you in with OAuth (the `lite` SSO default) usually report no tag spend,
because they give each renewed sign-in a new key.

Use the type menu, the provider menu (estimates only), or search to narrow the rows. Use
**Hide tags** to remove tags you do not track, such as `tool:`; this browser remembers them.
The selected period and environments apply to this view. A request can have several tags, so
do not add the rows to get total spend.

## Request Tags

HYR Code sends [request tags](https://docs.litellm.ai/docs/proxy/request_tags) with LiteLLM
Claude, Codex, and OpenCode agent turns, so you can track spend by tag on the gateway. Titles,
commit messages, and other text generation do not carry tags.

- HYR Code adds tags for the repository and the project name. It also adds a tag such as
  `jira:PROJ-1234` for each Jira issue linked to the thread. To replace the repository tag,
  change **LiteLLM default request tag** in **Settings > Providers > Advanced**. Choose **Off**
  to send only tags set on the thread.
- To set tags for one thread, use **Tags** in the composer. The **Project** field replaces
  the automatic project tag. Use **Jira ticket** and **Environment** to add values in
  those categories. Use **Other tags** for categories such as `team:platform` or `tool:my-tool`.
  Separate values with commas. A tag can have 64 characters, with its category. Tag changes
  apply from the next message after the thread's background work ends.
- Threads that a thread starts, such as delegated tasks, forks, and threads an agent creates,
  copy its tags. A scheduled task keeps the tags you set on it.

## Limits

- LiteLLM Codex uses its own config directory, so it does not read your usual Codex config or
  skills. A Codex provider you switch to LiteLLM might not resume threads it started before
  the switch.
- When the selected text generation model is not on the gateway, commit messages, titles,
  and branch names use the first gateway model.
- LiteLLM Codex does not accept `-c` or `--config` in **Launch arguments**, because Codex
  would then skip the gateway.
- LiteLLM OpenCode does not work with **Server URL**; HYR Code must start the OpenCode server.
- LiteLLM OpenCode does not send request tags if you set `OPENCODE_CONFIG`.
- A thread from before HYR Code 0.1.8 can share a LiteLLM Codex or OpenCode process with other
  threads. It keeps the tags that process started with until the process stops.
- The launcher is not available on Windows yet.
