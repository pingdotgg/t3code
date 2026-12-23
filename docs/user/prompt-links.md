# Prompt links

A prompt link opens AgentVela with a prefilled draft—useful for sharing prompts or adding one-click fixes in pull request comments.

Links **never** auto-send or change your permission mode, branch, or worktree. They only open a draft for you to review and send.

## Create a link

- **From the composer**: Open the command palette and choose **Copy prompt link** (or **Copy prompt link with repo and model** on GitHub projects).
- **From a sent message**: Click **Copy prompt link**. A mobile build without a hosted web UI copies an `agentvela://new?prompt=…` link, which opens the installed app.
- **By hand**, targeting your hosted or local web UI origin (for example `https://relay.example.com`; URL-encode the prompt, e.g. with `encodeURIComponent`):

```text
https://relay.example.com/new?prompt=Rate%20my%20swearing
https://relay.example.com/new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
https://relay.example.com/new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

| Parameter  | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `prompt`   | Draft text (up to 8,000 characters). Required unless `pr` is set. |
| `repo`     | GitHub repository (`owner/name` or URL).                          |
| `provider` | Provider ID (e.g. `codex`, `claude`).                             |
| `model`    | Model ID or name for that provider.                               |
| `pr`       | GitHub pull request (`owner/name/123` or URL).                    |

## How links open

In a hosted web UI, the link first asks whether to use the desktop or mobile app, or this browser when connected to a machine (**Remember my choice** skips this next time). If links always open the app, clear **Remember my choice** on that page to be asked again. Reloading the page or going back to it doesn't open the app a second time; use the button on the page.

- **No `repo`**: Opens a no-project draft on your last-used machine.
- **`repo`**: Opens in your most recent project for that repo (or offers **Clone** / **Use without project**).
- **`provider` / `model`**: Applied if configured; otherwise falls back to your default with a notice.
- **`pr`**: Opens the thread linked to that PR, or prepares a new worktree draft on the PR branch after you confirm checkout.
- **Thread prompt link** (`https://relay.example.com/<environment>/<thread>?prompt=…`): Prefills that thread's composer (asks before overwriting an existing draft).

AgentVela strips invisible characters (such as zero-width and hidden tag characters) and warns you if a prompt contained them.

## Share a thread

**Copy thread** copies a link (`https://relay.example.com/threads/<environment>/<thread>`) that opens in AgentVela on desktop, web, or mobile and pastes into any composer as a thread chip. Only someone connected to the machine running that thread can view it. Without a hosted web UI configured, it copies a `t3-thread://` link that works inside AgentVela only.
