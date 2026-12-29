# Codex

T3 Code runs OpenAI's Codex CLI on your environment and uses the CLI's own sign-in.

## Set up Codex

Click **Set up** next to Codex on the Welcome page, or select Codex in **Settings → Providers** and choose **Sign in**. T3 Code installs the Codex CLI if it is missing, then signs you in.

- **Same computer**: OpenAI's sign-in page opens in your browser. Sign in with your ChatGPT account and T3 Code updates.
- **Another device**: T3 Code shows a code. Open the link, enter the code, and sign in. The first time, turn on device code sign-in in your ChatGPT security settings.
- **API key**: Choose **Use API key** instead of **Sign in** and paste your key.
- **Your own login**: You can also run `codex login` on the environment's machine. To use a custom binary or `CODEX_HOME`, set **Command** or **Config folder** in a Codex provider's settings. See [provider setup](./install.md#providers).

If provider status checks time out on a slower machine, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` in the server environment and restart. See [Provider check timeouts](./install.md#provider-check-timeouts).

## Use multiple accounts

Configure multiple CLI logins with an **account folder** so work and personal accounts can continue the same threads:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | Config folder | Account folder      |
| -------------- | ------------- | ------------------- |
| Codex Work     | `~/.codex`    | _(leave empty)_     |
| Codex Personal | `~/.codex`    | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its Config folder and Account folder fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **Config folder**. Keep the account folder fresh—don't copy your full Codex home into it.
- The second account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Accounts that share a **Config folder** also share its `model_provider`. If that is a custom provider that doesn't use your OpenAI sign-in, add `-c model_provider=openai` to the **Launch arguments** of each instance that should use its own account. If `T3CODE_CODEX_LAUNCH_ARGS` is set in the environment, it replaces **Launch arguments**, so change or clear it instead.
- Use a separate **Config folder** (no account folder) if you want completely isolated sessions.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same **Config folder** from the model picker.

## Connect a ChatGPT account

Use the Codex CLI sign-in above for a better experience. It gives you Fast and Ultrafast speeds, image generation, audio input on models that support audio, Codex subagents, and your 5-hour and weekly usage limits in T3 Code, all with your same ChatGPT subscription. A ChatGPT account connection runs T3 Code's own copy of Codex without those features. Connections you made earlier keep working.

To move a connection to the Codex CLI on web or desktop, open it in **Settings → Providers** and choose **Switch** under **Switch to Codex CLI**:

- Finish running threads first. Switching stops them, keeps thread history, and continues each thread in a new session from a summary.
- The main Codex provider uses the Codex CLI sign-in on that environment. It may be a different account or an API key, so check the account on the page before you start a turn. If the CLI is missing or signed out, install it and sign in on the same page.
- Other connections keep their own account folder and CLI sign-in.
- Choose **Switch back** on the same page to return to the ChatGPT connection.

To add a connection anyway, open **Settings → Providers → Add provider → Codex** and choose **Connect a ChatGPT account instead**. On mobile, choose **ChatGPT** in **Add provider**.

- **Usage limits**: **Manage usage** opens shared usage and credits in ChatGPT.
- **Remote sign-in**: If sign-in doesn't return automatically, paste the full `localhost` redirect URL into the sign-in panel.
- Signing out stops running threads while preserving history.

## Features and options

- Choose **Persistent** under **Reasoning** in the model picker to let Codex work longer on a task. This can use up your limits faster. Choose another level to turn it off. Only models and accounts that offer Persistent show it.
- **Default reasoning**: New threads and delegated tasks start at `model_reasoning_effort` from `config.toml` when the model offers that level. Otherwise they use the model's own default. A level you choose or save as a default in T3 Code wins.
- **Image generation**: Supported when your Codex version, model, and account allow it. If disabled in Codex config, add `-c features.image_generation=true` to the instance's **Launch arguments** (applies to new sessions).
- To generate audio, type `$sound` in a Codex thread, select **Sound**, and describe the clip. Try “Make a five-second stereo loop of rain falling on a tent.” T3 Code saves the WAV in the thread. Open it to play or download it. The Sound plugin must be installed and enabled for the Codex account on that environment.
- **Async questions**: Codex can ask a question while continuing to work; answer in the question panel (steers the active turn or starts a new one) or dismiss it without sending.
- **App access approvals**: Respond to external app access requests directly in chat (one-time, session, or permanent depending on the tool).
- **MCP OAuth sign-in**: Open **Settings → Tools**, select **Sign in** next to the server, approve in your browser, and paste the final redirect URL into **Finish sign-in** (requires provider management permission).
- **Daybreak**: Models with cyber access programs show a **Cyber Access** option (`Standard` or `Daybreak`, initialized from `daybreak = true` in `config.toml`).
- **Usage limits**: Limit stops display the exhausted window, reset time, and (on workspace plans) whether credits or spend limits need adjustment.
- **Feedback to OpenAI**: Send `/feedback <description>` in an existing Codex thread to upload conversation and Codex logs to OpenAI.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—T3 Code's built-in preview browser uses its own separate session.
