# Terminal

T3 Code includes integrated terminals running on the environment's host machine, with persistent scrollback across reconnects.

## Choose a shell

Set `T3CODE_TERMINAL_SHELL` in the T3 server's environment to an executable name or full path (no quotes or arguments) to override the platform default shell for new terminals. This does not affect agent commands or project setup/settle scripts.

Example for Git Bash on Windows (PowerShell, then fully quit and reopen T3 Code):

```powershell
[Environment]::SetEnvironmentVariable('T3CODE_TERMINAL_SHELL', 'C:\Program Files\Git\bin\bash.exe', 'User')
```

> Note: Use `bin\bash.exe`, not `git-bash.exe`. Remove with `$null` to restore the default.

## Follow a build or CLI agent

Thread indicators show terminal activity. For long builds, T3 Code can recognize tools such as `ninja` even when a shell script starts them. Enable thread notifications to hear when a recognized command finishes.

On Linux and macOS, run `ak-run ./build.sh` to track the whole script. Use `ak-claude` to get permission prompts and completion alerts, or `ak-codex` for completion alerts. These launchers add hooks for that invocation only. Run the original command directly to use your usual hooks.

## Links that open a browser

When a command in a terminal on a Linux host opens a web page, such as `gh auth login --web` or a dev server's `--open`:

- **Desktop app on that host**: the page follows **Open links in** (**Settings → Browser**), which picks your default browser (the default) or a new tab in the thread's built-in browser.
- **Other hosts**, such as a server started with `t3` on a headless or remote machine: the page opens as a new tab in the thread's built-in browser, so you see it on web and mobile.

Pages that aren't `http` or `https`, such as local files, open in the host's default browser. T3 Code also prints the URL in the terminal, unless the command hides that output, so you can open it yourself if no page appears.

A `BROWSER` you set is kept, even an empty one. You can set it in your shell profile, in the environment that launches T3 Code, or in a provider instance's environment. If a provider instance removes `BROWSER`, it stays removed. Not available on Windows or macOS, or when the T3 Code data folder path has spaces or quotes. There, commands open pages as before.

## Scrollback and navigation

Each terminal retains up to **5,000 lines** and **8 MiB** of scrollback on the server.

| Action                     | macOS                              | Windows / Linux                              |
| -------------------------- | ---------------------------------- | -------------------------------------------- |
| Scroll page up/down        | `Shift+PageUp` / `Shift+PageDown`  | `Shift+PageUp` / `Shift+PageDown`            |
| Jump to start / latest     | `Cmd+Shift+Home` / `Cmd+Shift+End` | `Ctrl+Shift+Home` / `Ctrl+Shift+End`         |
| Select all retained output | `Cmd+A`                            | `Ctrl+Shift+A` (`Ctrl+A` stays shell home)   |
| Paste                      | `Cmd+V`                            | `Ctrl+V` on Windows, `Ctrl+Shift+V` on Linux |
| Next / previous terminal   | `Cmd+Shift+]` / `Cmd+Shift+[`      | `Ctrl+Alt+]` / `Ctrl+Alt+[`                  |

On iOS/iPadOS, long-press the terminal to paste or choose **Select Text**.

## fish shell

T3 Code launches `fish` with `no-query-term` to avoid startup delays, which overrides universal `fish_features`. To keep custom flags or re-enable `query-term`, export `fish_features` in the environment that launches T3 Code.
