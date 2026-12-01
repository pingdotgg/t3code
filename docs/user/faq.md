# FAQ

## Is Cove Code a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. Cove Code drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Cursor, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers). (Longer read: [What is a harness?](https://t3.gg/blog/post/what-is-a-harness))

## Why use Cove Code instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `cove up` on any box and drive it from anywhere over your own [Cove Connect](./remote-access.md) control plane.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use Cove Code with my Claude Code subscription?

Yes.

## How much does Cove Code cost?

Nothing. You pay your own model/agent providers. Cove Code is free and open source (MIT), and Cove Connect runs on your own control plane, so there is no hosted plan or per-account machine limit. You can also use LAN or Tailscale.

## Can I fork or redistribute Cove Code?

Yes, for the source code. The [MIT License](../../LICENSE) covers source code only—not names, wordmarks, logos, or icons. Cove Code is an unofficial fork of T3 Code and is not affiliated with T3 Tools, Inc.; the T3 Code marks belong to T3 Tools, Inc. Any public fork or build must use its own branding and clearly state that it is unofficial and not affiliated with T3 Tools, Inc. See [TRADEMARK.md](../../TRADEMARK.md).

## Is there a limit on connected machines?

No. Cove Connect is self-hosted, so every machine you link belongs to your own control plane. There are no account tiers or paid machine limits.

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in Cove Code drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update Cove Code](./updating.md) on the machine running your agents.

## How do I use Cove Code remotely?

Your agents run wherever the Cove Code server runs (desktop, server, or VPS). Run `cove up` on that machine and connect via Cove Connect, LAN, Tailscale, or a self-hosted web client. See [Remote access](./remote-access.md).

## How do I use Cove Code on my phone?

Build the iOS or Android client from this repository ([mobile source build guide](../../apps/mobile/README.md)) and connect it to your computer with Cove Connect or a pairing link. The phone is a remote control—your host computer runs the agents and must stay on. See [Mobile app](./install.md#mobile-app) and [Remote access](./remote-access.md).

## Why does Cove Connect keep disconnecting?

Open **Settings → Environments**, select the machine, and choose **Details**—the first failed check identifies the cause. Confirm your control panel address, then see [Cove Connect troubleshooting](./t3-connect-troubleshooting.md). Tailscale also works great as a direct fallback.

## Will I get banned for using my subscription?

No. Cove Code stays within the TOS of Claude Code, Codex, Google Antigravity, Grok Build, Cursor, and official ACP bindings.

## Can I add a bunch of accounts for one provider?

Cove Code intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), Cove Code can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use an API key or OpenRouter instead of a subscription?

Yes. Add another provider instance in **Settings → Providers** with its own environment variables and endpoint (your subscription setup stays untouched). See [OpenRouter for Claude](./providers-claude.md#openrouter-and-local-routers) and [Providers](./install.md#providers).

## Does Cove Code support local models?

No. Cove Code focuses on frontier coding agents.

## Does my code go to Cove servers?

No. Code and prompts go directly from your machine to your chosen provider. With Cove Connect, traffic runs over end-to-end encrypted libp2p tunnels; your self-hosted control plane coordinates pairing and relays encrypted connections without reading them. Telemetry, relay tracing, and crash reporting are disabled by default. See [Product usage data](./telemetry.md).

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup or run **Delete now** in **Settings → Worktrees → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `cove` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Binary path** in **Settings → Providers** if needed.
