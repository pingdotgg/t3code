---
slug: index
---

# CabriCode user guide

1. [Install CabriCode](./install.md) on the computer with your code. Sign in to one [coding agent](./install.md#providers) with your own subscription or API key.
2. Open a folder and choose [New thread](./thread-sidebar.md#start-a-thread). For parallel work in a Git repo, choose **New worktree** to give each thread its own branch and files.
3. Check the [permission mode](./permission-modes.md) before sending your request.

To work from a [phone or browser](./remote-access.md), keep that computer awake. Each computer running your agents is an **environment**. Other devices reach it through a [CabriCode Cloud that you host](./self-hosting.md), your local network or Tailscale.

![Desktop, web, and phone clients connect to the CabriCode server on your host, which drives the coding agents installed there; agents talk directly to your provider](./images/how-it-works.svg)

## Documentation index

### Getting started

- [Install, sign in and import conversations](./install.md)
- [FAQ and licenses](./faq.md)

### Everyday workflow

- [Start, move, group or snooze threads](./thread-sidebar.md)
- [Messages, attachments, activity log and rewind](./composer.md)
- [Permission modes](./permission-modes.md)
- [Git, diffs, pull requests and issues](./source-control.md)
- [Subagents and delegation](./subagents.md)
- [Terminal](./terminal.md)

### Workspace tools & media

- [Browser, profiles and recordings](./browser.md)
- [Devices](./devices.md)
- [Visual replies and MCP apps](./html-renders.md)
- [SnapShots](./snap-shot.md)
- [Voice input](./voice-input.md)
- [Prompt links](./prompt-links.md)

### Projects, automation & customization

- [Project settings, cleanup and scheduled tasks](./project-settings.md)
- [Project configuration (`t3.json`) and actions](./t3-json.md)
- [Projects with several repositories](./multi-repo-projects.md)
- [Workflows](./workflows.md)
- [Text generation models](./text-generation.md)
- [MCP servers and skills](./tools.md)
- [Appearance and themes](./appearance.md)
- [Custom frontends on desktop](./custom-frontends.md)
- [Shortcuts and keyboard focus](./keybindings.md)

### Providers

- [Codex](./providers-codex.md)
- [Claude](./providers-claude.md)
- [Grok Build](./providers-grok.md)
- [Antigravity](./providers-antigravity.md)
- [OpenCode](./providers-opencode.md)
- [Kiro](./providers-kiro.md)
- [Pi](./providers-pi.md)
- [Muse Code](./providers-muse.md)
- [fx](./providers-fx.md)
- [GitHub Copilot](./providers-copilot.md)
- [ACP providers](./providers-acp.md)

### Remote, mobile & integrations

- [Host your own CabriCode Cloud](./self-hosting.md)
- [Remote access, sharing, guest links and moving threads](./remote-access.md)
- [CabriCode Cloud troubleshooting](./t3-connect-troubleshooting.md)
- [Home Screen widgets](./home-screen-widgets.md)
- [Connect outside agents over MCP](./outside-agents.md)
- [Secrets and headless 1Password](./secrets.md)

### Operations, monitoring & admin

- [Running CabriCode in the background](./background-service.md)
- [Updates and V1 recovery](./updating.md)
- [Usage, pricing and limits](./usage.md)
- [Diagnostics, power and issue triage](./diagnostics.md)
- [CLI reference (`cabricode`)](./cli.md)
- [Privacy, telemetry and crash reports](./telemetry.md)
- [Managed policy](./managed-policy.md)
