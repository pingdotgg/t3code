# FAQ

## Is L3 Code a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. L3 Code drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers).

## Why use L3 Code instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `l3 up` on any box and drive it from anywhere.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use L3 Code with my Claude Code subscription?

Yes.

## How much does L3 Code cost?

L3 Code is free. You pay your chosen model providers for usage or subscriptions.

## Can I fork or redistribute L3 Code?

The source code is available under the [MIT License](https://github.com/luinbytes/l3code/blob/main/LICENSE). See [NOTICE](https://github.com/luinbytes/l3code/blob/main/NOTICE) for attribution.

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in L3 Code drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update L3 Code](./updating.md) on the machine running your agents.

## How do I use L3 Code remotely?

Your agents run on the L3 Code host. Connect over a LAN or Tailscale, or add an SSH environment in the desktop app. See [Remote access](./remote-access.md).

## How do I use L3 Code on my phone?

Build the [mobile app](./install.md#mobile-app) and scan the host’s one-time [pairing QR code](./remote-access.md#pair-a-phone). Keep the host awake while you work.

## Will I get banned for using my subscription?

No. L3 Code stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

L3 Code intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), L3 Code can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does L3 Code support local models?

No. L3 Code focuses on frontier coding agents.

## Does my code go to L3 servers?

Your host sends code and prompts directly to your chosen provider. L3 Code runs without a central server or L3 account.

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup or run **Delete now** in **Settings → Worktrees → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

See [Install](./install.md) for release downloads or [Desktop artifacts](https://github.com/luinbytes/l3code/blob/main/docs/operations/00_development.md#desktop-artifacts) for local builds.

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.
