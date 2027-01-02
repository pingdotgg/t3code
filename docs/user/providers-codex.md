# Codex

Choose **Set up** on the Welcome page or **Settings → Providers → Codex → Sign in**. For another device, enable device code sign-in in ChatGPT security settings and enter the displayed code on the linked page. Alternatively choose **Use API key** or run `codex login` on the host.

## Use API gateways

To use several API keys on one environment, open **Settings → Providers → API gateways → Add gateway**. On mobile, choose **Add provider → API gateway**. Give each connection a name, enter its base URL (including the API path, such as `https://api.example.com/v1`) and save the key. You can also choose a [secret reference](./secrets.md). Changing the address requires a new key. To add a second key for the same address on web or desktop, use **Add another key** in the gateway menu. It copies the URL and extra model IDs. Give the new connection a distinct name so you can tell the keys apart in chat.

Use a gateway that supports the OpenAI Responses API and a compatible Codex CLI on the server. Pick the connection by name in the chat model picker. Each connection has its own sessions and uses the same Codex installation.

The Providers page groups gateways by model ID. Opening it or the model picker refreshes the model lists. A successful list request only confirms access to `/models`. Some services list models publicly or restrict individual models. If listing fails, T3 Code keeps the last list for that connection during the current session. You can also enter model IDs manually. A rejected key makes the connection unavailable until a successful check.

To verify a particular model, select **Test model** beside its gateway, or tap the model on mobile and pick a gateway. After confirmation, T3 Code sends a short prompt to `/responses` without chat history or project files. Your provider may charge for this test. Automatic refreshes never send prompts.

## Use multiple accounts

Choose **Settings → Providers → Add provider → Codex** for a second CLI login. Sign in on the host using a fresh directory.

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
- Use a separate **Config folder** (no account folder) if you want completely isolated sessions.

To switch accounts mid-thread, pick another compatible Codex instance sharing the same **Config folder** from the model picker.

## Connect a ChatGPT account

**Add provider → Codex → Connect a ChatGPT account instead** (**ChatGPT** on mobile) runs a separate copy without CLI features such as image generation, subagents and usage windows. If remote sign-in stalls, paste the full localhost redirect into the sign-in panel.

On web or desktop finish work before **Switch to Codex CLI → Switch**. Switching stops running threads and resumes from summaries. Check the CLI login first, especially on the main instance. **Switch back** reverses the choice.

## Features and options

- **Persistent** reasoning can consume limits faster. T3 Code overrides `model_reasoning_effort` when you explicitly select a level.
- For supported accounts enable image generation in new sessions with `-c features.image_generation=true` in **Launch arguments**. For audio install and enable Sound and type `$sound`.
- For MCP OAuth select **Settings → Tools → Sign in**, approve in your browser and paste the redirect into **Finish sign-in**.
- `/feedback <description>` uploads the conversation and Codex logs to OpenAI.

## OpenAI Chrome extension

Using your signed-in Chrome profile via [OpenAI's Chrome extension](https://learn.chatgpt.com/docs/chrome-extension) requires a browser connection for the Codex thread. For remote environments, forward the remote page's port or use a reachable URL—T3 Code's built-in preview browser uses its own separate session.
