# Runtimes

A runtime is a container or dev environment that a project runs inside. When a project's **Run in** setting names a runtime, Claude and Codex sessions, terminals, project scripts, and git run inside it instead of on your machine. Other providers show "not supported in a runtime".

## Get started

1. Open **Settings → Runtimes** and choose **Add runtime**.
2. Pick a preset. Only the Devcontainer (`dev`) preset is tested; the others are marked **Unverified**, so read their commands before you rely on them.
3. Choose **Test** to check that T3 Code can read the runtime's status. Turn on **Check shared paths** to confirm the folders below are visible inside it. Test never starts or stops the runtime.
4. Open the project's settings and set **Run in** to the runtime, or leave it on **Auto**.

## Auto

**Auto** picks the first runtime in your list that has a detect path that exists in the project, such as `.devcontainer/devcontainer.json`. The row shows which runtime Auto picked and the path that matched. If nothing matches, the project runs on the host. The Docker presets have no detect path, so Auto never picks them; choose them in the project's **Run in**.

You can also set `runIn` in the project's [`t3.json`](./t3-json.md).

## Starting a runtime

The first start of a runtime for a project has to come from you: choose **Start runtime** from the **Runtime** row in thread details, or **Start** in the **Runtime** tab. Until then, anything that needs the stopped runtime, such as a new turn, fails and asks you to start it; choose **Retry** once it runs. After that first start, T3 Code starts the runtime for that project on its own whenever it is needed. It does not ask again when the runtime's definition files, such as `devcontainer.json` or the compose file, change later. Removing the runtime from Settings withdraws this, so adding it back asks again.

## Same paths inside the runtime

The project folder, its worktrees folder, and T3 Code's attachments folder must exist at the same paths inside the runtime. If a folder is missing there, add a bind mount at the same path and rebuild the runtime. If the paths cannot match, add a path map entry under **Settings → Runtimes** instead.

Claude and Codex keep their history in `~/.claude` and `~/.codex`. Mount these in the runtime user's home so that sessions there can resume earlier conversations. If one isn't shared, the thread shows a warning, and that provider still runs with its own history inside the runtime.

## Environment variables

T3 Code never sends the values under **Variables** to any connected app; they show as `••••••`, and saving keeps them. They are still stored in plain text in the server's settings file, so for a secret, add its name under **Passed through from this machine** instead. That forwards the variable from the environment T3 Code runs in.

T3 Code also forwards its own `CLAUDE_`, `T3CODE_` and `MCP_` variables, such as `CLAUDE_CODE_OAUTH_TOKEN`. It skips the ones that point at a file, folder or program on this machine, such as `CLAUDE_CONFIG_DIR` or `CLAUDE_CODE_SHELL_PREFIX`, because that path usually doesn't exist in the runtime. If it does, add the name under **Passed through from this machine**.

## Runtime tab

A project that runs in a runtime shows a box icon in the sidebar and a **Runtime** row in thread details. The color is the state: green is running, grey is stopped, amber is starting, and red is an error. Open the row to change **Run in** or start a stopped runtime.

Open the **Runtime** tab in the right panel to see the runtime's state, start, stop, or retry it, and read the last path check. The tab also shows each panel set up for the runtime, such as the job queue in the Devcontainer preset. A panel's command runs only while the tab is open, so nothing polls in the background. Turn on **Show running and queued counts in thread details** for a panel to count its running and queued rows on the **Runtime** row. Its command then also runs while that row is on screen and the runtime is running. The Devcontainer preset turns this on for its job queue. A panel can offer row actions, such as cancelling a job. They always ask before they run, and they run the command from your runtime settings.

## If a runtime is removed

Projects set to run in a runtime you remove show it as missing until you pick another **Run in**. They do not fall back to the host.
