# Welcome page

The Welcome page runs on a fresh local installation to help you verify an agent, optionally import existing projects and conversations, and connect the mobile app. Only one ready agent is required to start.

- Reopen it anytime from **Settings → About → Welcome page → Open**.
- To import more projects later, open **Settings → Projects → Import projects and their threads**. It scans the environment shown there and opens the full project list; pick another environment in Settings to import from it.
- Hosted `app.t3.codes` skips this page and prompts you to sign in to T3 Connect and run `ca-desktop connect` on your computer instead.

## Agents

Claude Code, Codex, and Antigravity are always listed first. Other agents on the computer follow, then **Add more agents** for everything else.

**Set up** opens one agent and walks you through numbered steps. Only one agent is open at a time.

1. **Install**: Installs the official CLI with the vendor's own installer. **Show command** shows what runs. Skipped when the CLI is already installed.
2. **Sign in**: Press **Open** to open the vendor's sign-in page in a new tab. Nothing opens until you press it.
3. **Paste the code**: When the page shows a code, paste it and press **Finish**. On the same computer the page finishes the sign-in by itself, so there is no third step.

Codex on another device shows a code instead: copy it, then enter it on the page that **Open** shows. **Other ways to sign in** lists other methods, such as an API key, and a terminal. **Cancel** stops the agent's install or sign-in.

- **Set up all**: Installs every agent that is not ready at the same time, then opens them one by one. When one is ready, the next one opens.
- **Older servers**: When the computer cannot install or sign in for you, the step opens a terminal with the command typed in.
- **Outdated or other agents**: **Update** or selecting the agent opens its page in **Settings → Providers**. **Browse** opens the ACP Registry.
- **Desktop CLI**: Click **Add to PATH** if the `ca-desktop` command isn't yet on your shell `PATH`.
- **From a chat**: When an agent is not installed or not signed in, its banner offers **Set up**, which opens this page with that agent's setup started.

Projects and the phone open once one agent is ready. Click **Start** then, or **Start without an agent** to enter the app immediately.

## Memory

With a context-agent provider turned on and its app running, **Memory** shows where the app makes the vectors its memory search uses, and lets you pick **Automatic**, **CPU** or **GPU (faster)**. The GPU is about five times faster and leaves the CPU free; Automatic uses the GPU when WebGPU works and the same model on the CPU otherwise. A change applies when the app next starts. The same choice, the model download and the WebGPU check are in **Settings → Context Agent → Memory**.

## Phone

Select **Set up** to scan the QR code for iOS or Android, then sign in to T3 Connect on both devices. If T3 Connect is unavailable or disabled by policy, pair with a code from **Settings → Sharing & access**.

## Projects and conversation import

Context Agent scans directories used by Claude Code, Codex, and Pi (turn on Pi under **Add more agents** to include Pi sessions), and the projects of the context-agent app when a context-agent provider is turned on.

- Git repositories active in the last 30 days with at least three conversations are pre-selected (excluding already-added projects, Codex scratch directories, and `Downloads`). Use **Review all** to customize the selection.
- Conversations active in the last 30 days are imported so you can continue them in Context Agent.

### Context-agent conversations

The context-agent app's open conversations are imported too, whatever their age. **Settings → Context Agent → Memory → Import the app's conversations as threads** opens this list again.

- Each one becomes a thread bound to the same conversation, so it carries on with that conversation's memory, Goal and permission mode. Nothing is copied into the app and no new vectors are made.
- A conversation that a thread already holds, in any project, is not imported again. Threads you started in Context Agent count.
- Left out: conversations the app imported from Claude Code or Codex (their own transcripts are imported instead), conversations nothing was said in yet, and conversations whose folder is gone. Context Agent does not change or archive them in the app.
- A thread's messages fill in shortly after the import, read whole from the app. A thread whose messages did not arrive gets them when you import the project again.

### Import limits

Conversation import is best-effort:

- Keeps the first user prompt and the most recent visible user/assistant messages (up to 200 messages total), omitting tool activity and attachments.
- Skips malformed/empty sessions, files over 4 GiB, sessions over 32 MiB of kept text/metadata, or sessions with over 100,000 records.
- Each import pass reads up to 100 conversations and 4 GiB per project. Reopen the Welcome page and select the project in **Review all** to continue importing a larger batch; already-imported conversations are skipped.
