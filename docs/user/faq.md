# FAQ

## Is Dum-E a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. Dum-E drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, OpenCode, Google Antigravity, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers). (Longer read: [What is a harness?](https://t3.gg/blog/post/what-is-a-harness))

## Why use Dum-E instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `dume up` on any box and drive it from anywhere.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use Dum-E with my Claude Code subscription?

Yes.

## How much does Dum-E cost?

Nothing. You pay your own model/agent providers.

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in Dum-E drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update Dum-E](./updating.md) on the machine running your agents.

## How do I use Dum-E remotely?

Your agents run wherever the Dum-E server runs (desktop, server, or VPS). Run `dume up` on that machine and connect over Tailscale, SSH or your LAN. See [Remote access](./remote-access.md).

## Will I get banned for using my subscription?

No. Dum-E stays within the TOS of Claude Code, Codex, Google Antigravity, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

Dum-E intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), Dum-E can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does Dum-E support local models?

No. Dum-E focuses on frontier coding agents.

## Does my code go to Dum-E servers?

No. Code and prompts go directly from your machine to your chosen provider. Remote connections go straight between your own devices, and Dum-E sends no usage data.

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup in **Settings → Worktrees → Cleanup**, or run **Delete now** in **Settings → Maintenance → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `dume` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Command** in **Settings → Providers** if needed.
