# Antigravity

Choose **Set up** on Welcome or enable **Settings → Providers → Antigravity**. Use `agy` 1.5.1+ on the host or install the managed runtime (allow 1.25 GiB free). Choose **Sign in** and complete browser sign-in. For a remote host paste Google's completion code or full URL into T3 Code. Use **Command** to pin an executable and update custom installations manually.

## Sign-in methods

Choose **Sign-in method** in the Antigravity instance settings:

| Method                         | Credentials                                                             |
| ------------------------------ | ----------------------------------------------------------------------- |
| **Google account**             | Personal Google browser sign-in                                         |
| **Gemini Enterprise**          | Browser sign-in, GCP project, and GCP location                          |
| **Gemini API key**             | API key (no browser required)                                           |
| **Agent Platform / Vertex AI** | API key, or GCP project + location with Application Default Credentials |

API keys are stored outside `settings.json`, and ambient `GEMINI_API_KEY` / Google env vars do not override the instance's configured method.

## Skills and attachments

Project skills load from `.gemini/skills`, `.agents/skills` then `.agent/skills`. Global skills live in `~/.gemini/config/skills` or `~/.gemini/antigravity-cli/skills`. When `~/.gemini/config/mcp_config.json` lists servers, another available provider handles titles and commit messages.

Supported Gemini models take video directly. Audio requires a compatible runtime and up to 20 MiB per file. Images, documents and audio share 50 MiB per message. Other files pass by path.

For native `/goal`, **Stop** interrupts work. Tell Antigravity to drop the goal before starting another task.

## Multiple accounts and removal

Add a separate Antigravity instance in **Settings → Providers** for each Google account (runtimes are shared on disk).

- With **Auto-pick accounts** on (the default), Antigravity appears once in the model picker and each new thread starts on the account with the most usage left for its model's quota pool. Turn it off in **Settings → Threads** to choose the instance yourself.

| Action                              | Effect                                                                  |
| ----------------------------------- | ----------------------------------------------------------------------- |
| **Disable**                         | Stops sessions; keeps saved login and history.                          |
| **Sign out** (or `/logout` in chat) | Stops sessions and removes saved login; keeps history.                  |
| **Remove downloaded runtime**       | Deletes shared runtime after instances are disabled; keeps credentials. |

## Usage and troubleshooting

For **Usage → Limits** enable [usage access](./usage.md) with a Google sign-in and Antigravity 1.5.22+. Refresh provider status after updates. Check [account plans](https://antigravity.google/docs/plans) for subscription errors.
