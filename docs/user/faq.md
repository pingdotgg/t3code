# FAQ

## Is CabriCode a harness?

No. A harness turns an LLM into an agent (tools, execution loop, and results)—like Claude Code's Agent SDK or Codex App Server. CabriCode drives those harnesses through one fast interface; it does not work without at least one installed agent.

Bring your own: Claude Code, Codex, Grok Build, OpenCode, Google Antigravity, Kiro, Pi, Muse Code, fx, GitHub Copilot, or any [ACP agent](./providers-acp.md). See [Provider setup](./install.md#providers). (Longer read: [What is a harness?](https://t3.gg/blog/post/what-is-a-harness))

## Why use CabriCode instead of Claude Code or the Codex app?

- **Bring your own subscription**: Use Claude, Codex, and every other agent you already have installed in one place.
- **Remote-first**: Run `cabricode up` on any box and drive it from anywhere.
- **Native mobile app**: Approve steps, review PRs, and steer threads from iOS and Android.
- **Open source (MIT)**: Fork the source code under your own branding if you ever want something different.

## Can I use CabriCode with my Claude Code subscription?

Yes.

## How much does CabriCode cost?

Nothing. Use your existing Claude Code subscription or another [provider account](./install.md#providers). CabriCode Cloud is optional and [you host it yourself](./self-hosting.md), so it costs what your server and domain cost. You can also use LAN or Tailscale without a cloud.

## Can I fork or redistribute CabriCode?

Yes, for the source code, which is under the [MIT License](https://github.com/ElCabrii/CabriCode/blob/main/LICENSE). CabriCode is itself an unofficial fork of T3 Code, not affiliated with T3 Tools, Inc. The license does not cover T3 Code's name, wordmark, logos, or icons. See [TRADEMARK.md](https://github.com/ElCabrii/CabriCode/blob/main/TRADEMARK.md).

## How many machines can I connect to CabriCode Cloud?

As many as your server can carry. CabriCode Cloud sets no limit.

## Why is my Claude 5-hour limit draining so fast?

Since v0.1.7, Claude in CabriCode drains your 5-hour limit at the same rate as Claude Code directly (an earlier Anthropic Agent SDK discrepancy has been resolved). If you still see it, [update CabriCode](./updating.md) on the machine running your agents.

## How do I use CabriCode remotely?

Your agents run wherever the CabriCode server runs (desktop, server, or VPS). Run `cabricode up` on that machine and connect via a [CabriCode Cloud that you host](./self-hosting.md), LAN, or Tailscale. See [Remote access](./remote-access.md).

## How do I use CabriCode on my phone?

Open your CabriCode Cloud in the phone's browser, or [build the mobile app](./install.md#mobile-app) and connect it with CabriCode Cloud or a pairing link. The phone is a remote control—your host computer runs the agents and must stay on. See [Remote access](./remote-access.md).

## Why does CabriCode Cloud keep disconnecting?

Open **Settings → Environments**, select the machine, and choose **Details**—the first failed check identifies the cause. See [CabriCode Cloud troubleshooting](./t3-connect-troubleshooting.md). Tailscale also works great as a direct fallback.

## Will I get banned for using my subscription?

CabriCode drives each provider's own CLI or SDK with your own sign-in. We can't speak for the providers, so check their terms.

## Can I add a bunch of accounts for one provider?

CabriCode intentionally does not include an automatic multi-account switcher to avoid risking provider TOS bans. Adding a separate work/personal account is supported ([Codex](./providers-codex.md#use-multiple-accounts), [Claude](./providers-claude.md#multiple-accounts-and-presets)). For larger pools managed externally (e.g. via [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)), CabriCode can display pooled limits under Usage ([Connect a hub](./usage.md#connect-a-cliproxyapi-hub)).

## Can I use local models or an API key?

CabriCode focuses on frontier coding agents. See [Claude routers](./providers-claude.md#openrouter-and-local-routers) and [text generation](./text-generation.md) for titles and summaries. Chat requires a configured agent.

## Does my code go to anyone's servers?

No. Code and prompts go directly from your machine to your chosen provider, and there are no CabriCode servers besides the ones people host themselves.

With CabriCode Cloud, what you see and type on another device passes through that cloud, where its encryption ends. Whoever runs the server could read it, so use one you or your organization controls. The cloud stores your account, issues, and audit log, but no conversations unless you share one. To keep traffic off it, connect over LAN or Tailscale.

CabriCode sends usage events only where `T3CODE_TELEMETRY_HOST` is set, and by default it isn't. The model list and the optional local voices come from T3 Code's public GitHub, without any information about you. Check [telemetry and mobile diagnostics](./telemetry.md) separately.

## Worktrees are eating my disk. How do I clean them up?

Enable automatic cleanup in **Settings → Worktrees → Cleanup**, or run **Delete now** in **Settings → Maintenance → Cleanup**. See [Storage cleanup](./project-settings.md#storage-cleanup).

## Is there voice input?

Yes—on-device speech on iOS, Android, and macOS 26+ desktop, or via a paired environment on web/desktop/mobile. See [Voice input](./voice-input.md).

## Does it work on Windows, Mac, and Linux?

Yes, all three (desktop app and CLI). Note: there is no standalone `cabricode` binary for Intel Macs (use the desktop app there), and Windows users can also run agents inside WSL. See [Install](./install.md).

## Why is my provider not showing up?

Usually the provider CLI is not installed, not signed in, or not on the `PATH` of the **server machine** (especially with version managers). Authenticate on the server machine first (e.g. `codex login` or `claude auth login`) and set **Command** in **Settings → Providers** if needed.

For connection failures, check [environment diagnostics](./t3-connect-troubleshooting.md).

## Open source licenses

Open **Settings → About → Legal → Open source licenses → View licenses** or **Settings → About CabriCode → Open source licenses** on mobile.
