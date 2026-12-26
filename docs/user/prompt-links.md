# Prompt links

A prompt link opens Cue with a prefilled draft—useful for sharing prompts or adding one-click fixes in pull request comments.

Links **never** auto-send or change your permission mode, branch, or worktree. They only open a draft for you to review and send.

## Create a link

- **From the composer**: Open the command palette and choose **Copy prompt link** (or **Copy prompt link with repo and model** in a project with a recognized source control host).
- **From a sent message**: Click **Copy prompt link**.
- **By hand** (URL-encode the prompt, e.g. with `encodeURIComponent`):

```text
https://cue.heyparley.app/new?prompt=Rate%20my%20swearing
https://cue.heyparley.app/new?prompt=Fix%20the%20build&repo=owner/name&provider=codex&model=gpt-5.5
https://cue.heyparley.app/new?pr=owner/name/123&prompt=Fix%20the%20failing%20check
```

| Parameter  | Description                                                       |
| ---------- | ----------------------------------------------------------------- |
| `prompt`   | Draft text (up to 8,000 characters). Required unless `pr` is set. |
| `repo`     | Repository: `owner/name` on GitHub, or a repository URL.          |
| `provider` | Provider ID (e.g. `codex`, `claude`).                             |
| `model`    | Model ID or name for that provider.                               |
| `pr`       | Pull request: `owner/name/123` on GitHub, or a pull request URL.  |

## How links open

Opening a link on `cue.heyparley.app` asks whether to use the desktop/mobile app, the current browser, or the download page (**Remember my choice** skips this next time). If links always open the app, clear **Remember my choice** on that page to be asked again. Reloading the page or going back to it doesn't open the app a second time; use the button on the page.

- **No `repo`**: Opens a no-project draft on your last-used machine.
- **`repo`**: Opens in your most recent project for that repo (or offers **Clone** / **Use without project**).
- **`provider` / `model`**: Applied if configured; otherwise falls back to your default with a notice.
- **`pr`**: Opens the thread linked to that PR, or prepares a new worktree draft on the PR branch after you confirm checkout.
- **Thread prompt link** (`https://cue.heyparley.app/<environment>/<thread>?prompt=…`): Prefills that thread's composer (asks before overwriting an existing draft).

`repo` and `pr` URLs work on any source control host Cue supports, such as GitLab or Bitbucket Cloud. Links to other hosts are refused, and a repository off GitHub is always shown with its host.

Cue strips invisible characters (such as zero-width and hidden tag characters) and warns you if a prompt contained them.

## Share a thread

**Copy thread** copies a link (`https://cue.heyparley.app/threads/<environment>/<thread>`) that opens in Cue on desktop, web, or mobile and pastes into any composer as a thread chip. Only someone connected to the machine running that thread can view it.
