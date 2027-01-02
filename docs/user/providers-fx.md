# fx

Run [fx](https://fx.sh) in T3 Code using the fx login and backends configured on your server machine. Requires **fx 0.0.13+** (macOS 15+ for releases after 0.0.13).

## Set up and update

1. Enable **fx** in **Settings → Providers** and click **Install** (or install fx yourself with `curl -fsSL https://fx.sh/setup.sh | bash` and set **Command** if `fx` isn't on `PATH`).
2. Pick a backend under **Account** (Vercel AI Gateway, Google, Codex subscription, or Grok subscription) and click **Sign in**. API keys use `fx login vercel --api-key` or `fx login google --api-key` on the server.

To sign out, run `fx logout` with `vercel`, `google`, `codex`, or `grok` on the server. For Google, this also removes a saved Gemini API key. If this provider has its own `FX_HOME`, set it first.

Instances share a login when they use the same fx profile (`FX_HOME`, which defaults to `$HOME/.fx`). On macOS, Vercel and Google sign-ins stay shared through the Keychain.

- **Updates**: Click **Update** in **Settings → Providers** for standalone (`fx upgrade`) or Homebrew (`fx-agent`) installs. Update mise, MacPorts, Nix, or dev-channel installs manually.

## Backends, models, skills, and MCP

- **Backends**: fx supports Vercel AI Gateway, Google, Codex, Grok, and custom OpenAI-compatible endpoints. Each backend appears under its own heading in the model picker; switching backends applies per thread without changing your terminal's `fx provider` default. Signed-out backends say so in the model picker; sign in to them from **Settings → Providers**.
- **Default model & effort**: **Default** uses fx's configured default for that project folder. **Effort** defaults to Medium.
- **Skills & MCP**: Type `$` to invoke skills discovered by fx (case-insensitive deduplication; type exact case if two skills differ only in casing). MCP servers load from `~/.fx/mcp.json`.

## Permission modes and steering

| Mode            | Behavior                                                                                     |
| --------------- | -------------------------------------------------------------------------------------------- |
| **Supervised**  | Asks before edits and commands; reads proceed without asking.                                |
| **Auto**        | Handles routine actions automatically; forwards remaining prompts to you.                    |
| **Full access** | Runs all actions without asking (requires **fx 0.0.14+**; refresh provider after upgrading). |

- **Auto-accept edits** is not supported (falls back to Supervised). Changing modes reloads the fx session.
- On fx 0.0.14+, setting a mode in T3 Code also updates fx's saved default permission mode.
- Steering into a running turn stops that turn and answers the new message in the same session.

## Sub-agents and limitations

- **Sub-agents**: Shown as child threads with their task and summarized reply (individual steps are hidden). fx does not forward sub-agent permission prompts—use **Auto** or **Full access** so sub-agents don't stall waiting for approval.
- **Not supported**: **Auto-accept edits**, and T3 Code text generation (titles, commit messages, PR descriptions, branch names)—pick another provider for those.
