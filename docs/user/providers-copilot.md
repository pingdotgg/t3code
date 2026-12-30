# GitHub Copilot

## Set up GitHub Copilot

1. Install the CLI on the server machine: `npm install -g @github/copilot`.
2. Open **Settings → Providers**, select the environment, and enable **GitHub Copilot** (set **Command** if `copilot` is not on `PATH`).
3. Click **Sign in**. If you already use the GitHub CLI (`gh`), Copilot can use that login and you can skip this step.

For Enterprise Cloud choose that sign-in method and enter your `ghe.com` address. On another device open the sign-in link and enter the displayed code.

## Switch accounts safely

- Without a system keychain, approving file storage saves an **unencrypted** login in `~/.copilot/config.json` (or under `COPILOT_HOME`). Remove it there manually to sign out.
- **Sign out** affects the terminal and other providers sharing that login, stops running threads and can fall back to another account. For a `gh` login use **Switch account** to give Copilot its own login.
- **Use GitHub token** overrides the login for one instance. Selecting a [repository account](./source-control.md#several-github-accounts) doesn't switch Copilot itself.

## Models and context window

Select a larger context explicitly if it costs more. For custom models edit `providers.json` on the host and refresh status. `COPILOT_PROVIDER_*` variables override that file. Pick a custom agent from `.github/agents` using **Agent**. The thread's model wins.

## Permission modes

- **Supervised**: Asks before edits and commands. Copilot reads files in the workspace, and runs commands it considers read-only, without asking.
- **Auto-accept edits**: Accepts edits inside the thread's folders and asks for the rest.
- **Auto**: Copilot reviews its own actions and asks about the ones it is unsure of.
- **Full access**: Runs without approval prompts, except for the few actions Copilot still asks about.

Declining an action does not end the turn. Copilot is told you declined and carries on without it. Use **Stop** to end the turn.

Company policies and sandbox escapes can still require approval in Full access. Project hooks, language servers and project MCP servers can run in Full access or after trusting the repository in Copilot CLI. Review them before granting trust.

If your Copilot CLI can't check repository trust before loading extensions, T3 Code turns them off for the session. Update the CLI to remove this restriction.

**Stop** ends background agents. Close a conversation in the Copilot CLI before resuming it here.

## Coming from the ACP Registry

A Copilot agent you added from the ACP Registry keeps working, along with its threads. **Add provider** now offers this dedicated provider instead. The two don't share threads, so start new threads on **GitHub Copilot** to switch.
