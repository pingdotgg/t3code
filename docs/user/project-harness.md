# Play a branch with the project's harness

A project can name one **harness** executable in its `t3.json`. T3 Code uses it to set the project up on a machine, ready each worktree, and run a session of the real app, such as a game, that you play in T3 Code or an agent playtests. After a session, the harness's review packet is stored on the change, so the pull request opens on its evidence.

```json
{
  "harness": "harness/gw"
}
```

The path is relative to the checkout's root, and it must name a file inside the checkout.

T3 Code runs the harness in the **project folder** (the main checkout) for every branch and worktree, and tells it which checkout to play. A fix to the harness reaches every branch as soon as the project folder has it, so keep that folder up to date. Only if the project folder's `t3.json` names no harness does T3 Code run the played checkout's own.

## Approve the harness

The harness is the project's own code and runs on the environment's machine with your permissions, outside any agent sandbox. T3 Code runs it only after a person approved the path for that project, under **Harness** in the project's settings or when you first play a branch. If the project folder's `t3.json` later names a different path, you are asked again. Approval covers the path, not the file's contents.

Agents can start sessions only from a thread in Full access, as with the project's other commands. An organization's [managed policy](./managed-policy.md) can turn the harness off (`worktreeLayoutCommands: false`).

## Set the machine up

Under **Harness** in the project's settings, **Check** lists what this machine needs and how to install anything missing: first what T3 Code itself uses to run a session's private desktop, its stream and its recording, then what the harness needs for the app. **Run setup** installs both. Setup can take a long time; you can leave the page while it runs.

Sessions run on Linux. T3 Code keeps its own desktop tools in its data folder and installs nothing system-wide; it can fetch them itself on Arch Linux. To use tools a machine already has, start T3 Code with `T3CODE_SCREEN_TOOLS` set to their folder.

The harness keeps installed tools and downloads in a cache folder shared by the project's checkouts. By default it is a folder in T3 Code's own data. If the harness already installed everything somewhere else before you used T3 Code, set **Harness cache folder** to that folder so setup does not download it all again. **Reset** goes back to T3 Code's folder.

## Play a branch

On a thread with its own worktree, or on a pull request whose branch has one, choose **Play this branch**. The session starts right away and takes over the main area beside the sidebar. While the harness builds the branch and loads the app, the view shows what it is doing; the picture appears once the app is ready to play. The app is isolated from the network, and the session records so you can mark moments.

- **Marks.** A mark notes a moment, or with **last N seconds** what just happened, so it becomes evidence in the packet. Only recorded sessions take marks. While you play, `F8` marks a screenshot of the moment and `F9` marks a clip of the range you picked (the last 30 seconds if none), without leaving the game. A shortcut uses the note you typed, or a stock note if the field is empty. The game does not receive these two keys; change them under **Settings → Keybindings** if it needs them.
- **Keyboard and pointer.** When T3 Code is served over HTTPS (for example with Tailscale Serve), the stream gets Escape and the clipboard. Over plain HTTP, Escape releases the pointer instead of reaching the game. Use the fullscreen button for keyboard lock.
- **Network reach.** The stream travels through T3 Code's own connection, so it works wherever T3 Code does, including remote connections.
- **Forgotten sessions.** A session you play stops by itself after 10 minutes with nobody watching it, and an agent's after 30 minutes without use, so none keeps the machine busy.

Closing the view ends the session, then T3 Code assembles and stores its packet and tells you how that went. A session an agent runs keeps running when you close its view. A running session shows an indicator on its thread, so you can find it again from anywhere. The mobile app shows the session's state with **Mark** and **Stop**; play the stream from the desktop or web app.

On a pull request's **Packet** tab, **Play this** opens the claim from the commit recorded in the packet, even if the pull request has moved on. T3 Code reuses a checkout of that commit when available. Otherwise it checks out the recorded commit separately so the pull request branch stays where it is. Mark a moment during the session to include new evidence when you stop.

## Free up space after playing

Idle checkouts use no harness slots. By default, T3 Code removes eligible worktrees one day after settlement. To change the delay, go to **Settings → Worktrees → Cleanup → Delete settled worktrees**. Choose **0** for the next cleanup. An active session or harness command keeps its checkout until a later cleanup.

With the default [file protection](./project-settings.md#storage-cleanup), cleanup keeps worktrees with uncommitted changes. Removing a worktree discards ignored files such as builds and saved worlds, along with raw session recordings. The branch, thread history and stored review packets remain. If the project folder declares the harness, **Play this branch** on the thread restores the checkout from its branch. The first build may take longer.

## Run a playtest

**Run playtest** asks the thread's agent to start a hidden, recorded session, play the change's claims, mark what it sees and stop the session, which stores the packet.

## For harness authors

T3 Code runs each session's private desktop (1280x720, every window fullscreen), its stream and its recording, and decides when the session ends. The harness sets the machine up, builds the app, and runs it on the desktop it is given.

T3 Code runs the harness with the played checkout as its working directory. It may be the project folder's copy playing another checkout, so play `T3CODE_WORKTREE_PATH` and find your own scripts beside the executable.

| Verb                                                                   | Runs                                                                                   |
| ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `doctor --json`                                                        | Lists what the app needs with its state and instructions. Not the desktop tools.       |
| `setup`                                                                | Installs what `doctor` reports missing.                                                |
| `prepare`                                                              | Readies a checkout, such as a first build. T3 Code runs it when a worktree is created. |
| `session run --by person\|agent --net isolated\|direct [--claim <id>]` | Builds if needed, runs the app on the session's desktop, and stays until it ends.      |
| `mark [--last <seconds>] -- <note>`                                    | Marks the running session. Fail if the session is not recorded.                        |
| `packet`                                                               | Assembles the packet folder (`packet.json` and its media).                             |

Every verb except `session run` prints one JSON document on standard output. The exit code reports the outcome, and a failure prints `{"ok": false, "error": "..."}`.

### `session run`

It runs in the foreground for the whole session, as T3 Code's own child. Start nothing detached: no supervisors or pid files.

- Print one JSON object per line on standard output. `{"phase": "Building the client"}` says what you are doing and is shown to the person waiting; print one before each slow step. `{"ready": true}` says the app is playable: T3 Code starts the recording and shows the stream then, and gives up after 30 minutes without it. `{"error": "..."}` just before a failing exit gives the reason, such as the compiler's first errors.
- Standard error is a free-form log. T3 Code keeps both streams in `run.log` in the session's folder.
- Exit with 0 when the session is over, and with anything else when it failed.
- On `SIGTERM`, stop the app and everything else you started, then exit with 0. T3 Code kills what is left after 20 seconds.
- `--net isolated` means the app gets no outbound network, which is yours to enforce, for example with your own sandbox. The desktop is reached through socket files, which you can bind into a sandbox without a network.

### Variables

Every verb gets these:

- `T3CODE_PROJECT_ROOT` and `T3CODE_WORKTREE_PATH`: the project folder and the checkout to play.
- `T3CODE_CACHE_PATH`: one folder per project on this machine, shared by its checkouts, for installed tools and downloads: the project's **Harness cache folder** when one is set. Checkouts share it, so key anything built there by what it was built from.
- `T3CODE_OUTPUT_PATH`: one folder per checkout, outside the checkout, where results go. T3 Code deletes it when the worktree is removed.
- `T3CODE_SLOT` is a number from 0 to 99 for the app's ports. Each checkout gets its own number while a harness session or command is active in that project. Overlapping commands in the same checkout share it. Once they all finish, the number is available again and can change on the next run.

`session run`, `mark`, and an agent's own commands during a session also get:

- `T3CODE_SESSION_PATH`: this session's folder, `$T3CODE_OUTPUT_PATH/sessions/<id>`. Keep your session files here. T3 Code keeps a checkout's five newest.
- `DISPLAY`: the desktop's X11 socket as a file path, which Xlib and `xdotool` accept. Inside a sandbox, bind that file somewhere and set `DISPLAY` to the path you bound it at. Do not use `:0`: in a sandbox that shares the machine's network, that reaches the machine's own display.
- `WAYLAND_DISPLAY`: the desktop's Wayland socket as an absolute path.
- `T3CODE_SCREEN_SIZE`: the desktop's size, `1280x720`.
- `T3CODE_SCREENSHOT`: an executable; `"$T3CODE_SCREENSHOT" out.png` writes a PNG of the desktop.

An agent gets these from its session tools and runs your own commands, such as a screenshot or input command, with them set.

### Files in the session folder

T3 Code writes `session.json` and rewrites it as the session moves on:

```json
{
  "id": "…",
  "by": "agent",
  "net": "isolated",
  "claim": null,
  "head": "<commit of the checkout at the start>",
  "startedAt": "<ISO time>",
  "readyAt": "<ISO time, or null>",
  "endedAt": "<ISO time, or null>",
  "recorded": true,
  "recording": "recording.mkv",
  "recordingStartedAt": 1796102191.26,
  "error": null
}
```

`recording.mkv` (H.264, 30 frames a second) is complete once `endedAt` is set. A moment's time in the recording is the wall clock minus `recordingStartedAt`, which is in Unix seconds.

`mark` appends one JSON object per line to `marks.jsonl` in the session folder, with times in milliseconds from the start of the recording (`atMs`, or `startMs` and `endMs`). It fails when `recorded` is false or `recordingStartedAt` is still null. T3 Code shows the number of lines as the session's marks.

`packet` reads the sessions under `$T3CODE_OUTPUT_PATH/sessions/`.
