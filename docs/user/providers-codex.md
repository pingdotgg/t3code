# Codex

T3 Code runs OpenAI's Codex CLI on your environment and uses the CLI's own sign-in.

## Set up Codex

Click **Set up** next to Codex on the Welcome page, or **Add provider → Codex → Sign in to Codex** in **Settings → Providers**. T3 Code installs the Codex CLI if it is missing, then signs you in.

- **Same computer**: OpenAI's sign-in page opens in your browser. Sign in with your ChatGPT account and T3 Code updates.
- **Another device**: T3 Code shows a code. Open the link, enter the code, and sign in. The first time, turn on device code sign-in in your ChatGPT security settings.
- **API key**: Pick **API key** as the sign-in method and paste your key.
- **Your own login**: You can also run `codex login` on the environment's machine. To use a custom binary or `CODEX_HOME`, add a Codex instance with **Configure manually**. See [provider setup](./install.md#providers).

If provider status checks time out on a slower machine, set `T3CODE_CODEX_PROBE_TIMEOUT_MS=60000` in the server environment and restart. See [Provider check timeouts](./install.md#provider-check-timeouts).

## Use multiple accounts

Configure multiple CLI logins with a **shadow home** so work and personal accounts can continue the same threads:

```bash
mkdir -p ~/.codex_personal
CODEX_HOME=~/.codex_personal codex login
```

| Instance       | CODEX_HOME path | Shadow home path    |
| -------------- | --------------- | ------------------- |
| Codex Work     | `~/.codex`      | _(leave empty)_     |
| Codex Personal | `~/.codex`      | `~/.codex_personal` |

![Settings → Providers with a Codex instance selected; its CODEX_HOME path and Shadow home path fields are highlighted](./images/provider-instance-card.webp)

- Both instances must share the same **CODEX_HOME path**. Keep the shadow directory fresh—don't copy your full Codex home into it.
- The shadow account needs file-based credential storage (`auth.json`); see [OpenAI's credential storage guide](https://learn.chatgpt.com/docs/auth#credential-storage).
- Use a separate **CODEX_HOME path** (no shadow home) if you want completely isolated sessions.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same **CODEX_HOME path** from the model picker.

## Connect a ChatGPT account

T3 Code can also run its own Codex runtime on a ChatGPT account connection. Open **Settings → Providers → Add provider → Codex** and choose **Connect a ChatGPT account instead**. Connections you made earlier keep working as before.

- **Usage limits**: T3 Code cannot show 5-hour and weekly limits for this connection. **Manage usage** opens shared usage and credits in ChatGPT. Use a Codex CLI subscription sign-in to see limits in T3 Code.
- **Remote sign-in**: If sign-in doesn't return automatically, paste the full `localhost` redirect URL into the sign-in panel.
- **Speed options**: Fast and Ultrafast speeds are not available on this connection. Use the Codex CLI sign-in for them.
- **Use existing CLI** on the connection's settings switches it to the Codex CLI.
- Disconnecting stops running threads while preserving history.

## Use an existing CLI proxy

If you already run a [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI), T3 Code can send a Codex instance's model requests through it instead of OpenAI. You still need the Codex CLI installed on the environment's machine.

The default Codex instance and existing manually configured instances can use the connection. [ChatGPT-managed instances](#connect-a-chatgpt-account) use their native sign-in.

### Add the connection

1. Open **Settings → CLI proxy** and select the environment.
2. Enter up to four addresses, separated by commas, in order of preference. A trailing `/` or `/v1` is optional: `http://192.168.0.101:8317, https://nas.example.ts.net:8443`.
3. Enter the proxy's **client key** and save.

T3 Code reaches the addresses from the machine that runs the server, so `localhost` means that machine. The client key is not the management key that [usage hubs](./usage.md#connect-a-cliproxyapi-hub) use.

### Turn it on for an instance

Open the Codex instance's settings and turn on **Use CLI proxy**. T3 Code tries each address in order and uses the first one that answers. The model list then comes from the proxy, so it may differ from the ChatGPT list.

- **No fallback**: While the switch is on, the instance only uses the proxy. It does not fall back to your OpenAI sign-in.
- **New session**: Turning the switch on or off, or changing the address list, starts a fresh provider session on the next turn.
- **No terminal**: An interactive provider terminal cannot be opened while the switch is on.

### Status messages

The instance's status shows one of these messages when it cannot use the proxy:

- `Configure at least one CLI proxy address on this machine.` Add an address under **Settings → CLI proxy**.
- `Set a valid client API key for the CLI proxy, then refresh.` Enter the proxy's client key, then refresh.
- `Could not reach the CLI proxy at: <addresses>.` None of the addresses answered. Check that the proxy is running and reachable from the machine that runs the server.

To go back to OpenAI, turn off **Use CLI proxy**.

## Features and options

- Choose **Persistent** under **Reasoning** in the model picker to let Codex work longer on a task. This can use up your limits faster. Choose another level to turn it off. Only models and accounts that offer Persistent show it.
- **Image generation**: Supported when your Codex version, model, and account allow it. If disabled in Codex config, add `-c features.image_generation=true` to the instance's **Launch arguments** (applies to new sessions).
- **Async questions**: Codex can ask a question while continuing to work; answer in the question panel (steers the active turn or starts a new one) or dismiss it without sending.
- **App access approvals**: Respond to external app access requests directly in chat (one-time, session, or permanent depending on the tool).
- **MCP OAuth sign-in**: Open **Settings → Tools**, select **Sign in** next to the server, approve in your browser, and paste the final redirect URL into **Finish sign-in** (requires provider management permission).
- **Daybreak**: Models with cyber access programs show a **Cyber Access** option (`Standard` or `Daybreak`, initialized from `daybreak = true` in `config.toml`).
- **Usage limits**: Limit stops display the exhausted window, reset time, and (on workspace plans) whether credits or spend limits need adjustment.
- **Feedback to OpenAI**: Send `/feedback <description>` in an existing Codex thread to upload conversation and Codex logs to OpenAI.

## Use Mac apps

If native Computer Use is configured in `~/.codex` on the server Mac, ask Codex to work in a Mac app such as Calculator. When a provider starts with its own Codex home, T3 adds the native tool to that home's `config.toml` if it is not already configured. No setup command is needed. T3 leaves existing plugin and `node_repl` settings alone and does not copy account credentials.

Ask in plain language. When Codex does not list the installed Computer Use skill in its catalog, T3 can still point Codex to the instructions. The native `node_repl` server is configured in Codex, not in T3’s MCP server settings.

Computer Use controls the server Mac, even from a remote client. macOS permissions, project restrictions and confirmations still apply. To opt a provider out, set `enabled = false` in its `[plugins."computer-use@openai-bundled"]` and `[mcp_servers.node_repl]` tables.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—T3 Code's built-in preview browser uses its own separate session.
