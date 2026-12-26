# Keybindings

Customize keyboard shortcuts in **Settings → Keybindings** on web and desktop. That page lists every available command ID and default binding.

To free a default shortcut, choose **Unassign** from its row menu (**Reset to default** restores it).

> Note: `mod` means `Cmd` on macOS and `Ctrl` on Windows and Linux.

## Common composer shortcuts

| Action                      | Default           | Notes                                                                                                                                    |
| --------------------------- | ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Start / finish dictation    | `mod+shift+d`     | `Esc` discards. See [Voice input](./voice-input.md).                                                                                     |
| Opposite queue/steer action | `mod+Enter`       | Uses the non-default follow-up behavior while a turn runs.                                                                               |
| Start thread in background  | `mod+Alt+Enter`   | Also `mod+Enter` in a new thread; opens a fresh draft immediately.                                                                       |
| Send and go to next thread  | `mod+Enter`       | In an idle thread; stays for a draft begun during a turn, queued messages, or background work. Add `Shift` if sending needs `mod+Enter`. |
| Send at fastest speed       | `mod+Shift+Enter` | Sends the focused draft with the fastest speed its model offers for this turn. A model without a speed option uses its usual settings.   |
| Send first queued message   | `Ctrl+Enter`      | Empty or unfocused composer on Windows/Linux, or once stopped; `mod+Shift+Enter` also works while typing. Steers, or starts a turn.      |
| Pick model                  | `mod+shift+m`     | `mod+shift+up/down` switches providers inside the picker.                                                                                |
| Pick host / environment     | `mod+shift+h`     | Bind **Composer: Cycle Host** to step without a menu.                                                                                    |
| Pick effort                 | `mod+shift+e`     | Use `ctrl+shift+,` to decrease effort or `ctrl+shift+.` to increase it without opening the picker. Use Control on Mac too.               |
| Pick permissions            | `mod+shift+a`     |                                                                                                                                          |
| Pick workspace mode         | `mod+shift+x`     | `mod+shift+l` reuses the previous worktree directly.                                                                                     |
| Pick Git branch             | `mod+shift+g`     |                                                                                                                                          |

Configure whether `Enter` sends or requires `mod+Enter` in **Settings → Chat → Send shortcut** (`Shift+Enter` always inserts a newline).

Type `/model ` in a draft to search. Use `Up` and `Down` to highlight a model, `Alt+Enter` to toggle its favorite star, and `Enter` to select it. `Escape` returns to the draft. With an empty search, `Left` focuses the provider strip; use `Left` and `Right` there to browse and `Up` to return to search.

Hover a model and click one of its bars to choose the model and effort together. The slider below the list changes effort for the selected model only. In the editor, `Tab` and `Shift+Tab` cycle supported levels unless the editor needs the key. Press `Escape` then `Tab` to leave the editor. In the permissions popover, moving the slider previews a mode. Press `Enter` or choose **Confirm** to apply it.

## Copy pull request and thread references

- `mod+shift+c`: Copies the open PR's URL (or copies a thread chip link when no PR is open).
- `mod+shift+k`: Copies the open PR's `#number`.

Remap under **Copy Link or Thread** and **Copy Number** in **Settings → Keybindings**.

## Find

- **Current thread** (`chat.find`, default `mod+f` outside terminals/previews): Searches all messages and plans in the thread (requires an up-to-date server). Use `Enter` / `Shift+Enter` to step through matches and `Esc` to close.
- **Diffs** (`mod+f` inside a diff or PR Code tab): Searches all loaded files in the diff, unfolding matching files. Not configurable. Very large uncommitted diffs only search files loaded so far.
- **PDF** (`preview.find`, default `mod+f`): Search the loaded document with the PDF pane focused. Press Esc to close Find.
- **Browser page** (`preview.find`, default `mod+f` in a desktop browser tab): Searches the open page. If a page handles `mod+f` itself, use the browser's **⋮** menu. Not supported in web clients or streamed browser tabs.

## Hardware keyboards on iPad and Android

- **iPad**: `Cmd+1`–`Cmd+9` open the first nine visible threads. Hold `Cmd` to see each thread's number; the numbers stay put until you let go, even if new activity reorders the list. `Cmd+K` opens the command palette (prefix with `>` for actions only); `Cmd+Shift+H` cycles host on a new thread. `Return` sends (`Shift+Return` for newline; `Cmd+Return` for opposite follow-up). Change Return behavior in **Settings → Keyboard**.
- **Android**: `Ctrl+1`–`Ctrl+9` open threads the same way, and holding `Ctrl` shows their numbers. Same composer Return behavior using `Ctrl` instead of `Cmd`. The on-screen keyboard's Return always inserts a newline.

## Edit the configuration file

Keybindings are stored on the environment's machine at `~/.t3/userdata/keybindings.json` as a JSON array:

```json
[
  { "key": "mod+g", "command": "terminal.toggle" },
  { "key": "mod+shift+g", "command": "terminal.new", "when": "terminalFocus" }
]
```

New default bindings are added on startup without overwriting customized commands. Invalid rules are ignored; an unparseable file falls back to defaults.

### Rule shape and key syntax

Each rule requires `key` and `command`, plus an optional `when` condition. Project scripts use `script.{id}.run` (e.g. `script.test.run`).

Join modifiers and keys with `+` (`mod`, `cmd`/`meta`, `ctrl`/`control`, `alt`/`option`, `shift`).

### When conditions

Available context keys: `terminalFocus`, `terminalOpen`, `previewFocus`, `previewOpen`, `rightPanelOpen`, `modelPickerOpen`, `usagePageOpen`, `composerFocus`, `draftThreadRoute`, `turnRunning`, `composerEmpty`, `editableFocus`, `isMac`, `isWeb`, `isDesktop`. Unknown keys evaluate to `false`.

Combine with `!`, `&&`, `||`, and parentheses:

```json
{ "key": "mod+j", "command": "terminal.toggle", "when": "terminalOpen && !terminalFocus" }
```

> Tip: `mod+1`–`mod+9` default to `isDesktop` so they don't hijack browser tabs. Remove that condition in Settings if you want thread jumps on web.

## Precedence

The last matching rule in `keybindings.json` wins, even across different commands. Place more specific rules after general ones.

## Commands with special behavior

- `thread.stop` (`Escape`): Interrupts the running turn outside text inputs, dialogs, menus, and the Find bar. In the composer, press `Escape` then `Tab` to move focus out without stopping the turn. You can also use the Interrupt button.
- `thread.popout` (desktop only) opens the thread in its own window or returns it to the main window. Enable **Settings → Labs → Thread pop-out windows** and assign a shortcut to use it.
- `thread.regenerateTitle`: Regenerates the focused thread's title (unbound by default).
- `thread.previousTurn` / `thread.nextTurn` (unbound by default): Jumps to the previous or next prompt in the open thread, like the minimap arrows.
- `thread.toggleRead` (unbound by default): Marks the focused thread's latest result read or unread.
- Select text in an assistant reply, then press `C` to cite it in the composer (`chat.citeSelection`), `S` to draft a question in a side chat (`chat.askSelectionInSideChat`), or `R` to read aloud starting there (`chat.readFromSelection`). The shortcuts apply only to available actions. Customize them in Settings → Keybindings. Keep the `assistantSelection` condition for single-letter keys.
- `thread.undo` (`mod+z`): Undoes recent sidebar actions (unpin, settle, snooze, archive, discard draft) within 5 seconds, including consecutive actions of the same kind.
- `navigation.back` (`mod+[`) / `navigation.forward` (`mod+]`): Moves through visited pages.
- On desktop, `Ctrl+Tab` (`thread.next`) and `Ctrl+Shift+Tab` (`thread.previous`) cycle through the sidebar in the same order as `mod+1` through `mod+9`. Browsers reserve these shortcuts for tabs.
- To switch by visit history, assign shortcuts to `thread.recent.next` and `thread.recent.previous` in **Settings → Keybindings**. With a Ctrl shortcut, hold Ctrl to see the list, press Tab to move, then release Ctrl to open the selected thread. Press Escape to cancel.
- `chat.new` / `chat.newLocal` / `chat.newWithoutProject` (`mod+alt+n`): Start new threads using your [new-thread defaults](./thread-sidebar.md#start-a-thread) or [without a project](./thread-sidebar.md#start-without-a-project).

## Reserved and platform shortcuts

- `mod+w` (desktop) closes the focused terminal, the selected range of right-panel tabs, or the active tab if there is no range. On web, browsers intercept `mod+w`. Rebind `rightPanel.close` and `terminal.close` to a shortcut such as `alt+w`.
- `mod+shift+t`: Reopens the last closed panel tab (files, diffs, PRs, browsers, devices) in order. Browser tabs reopen as fresh sessions. Rebind on web if your browser intercepts it.
- Keep `!terminalFocus` when remapping shortcuts that shouldn't intercept terminal input. `sidebar.toggle` ignores `Ctrl+B` inside terminals so `tmux` keeps its prefix (`Cmd+B` still works on macOS).

## Desktop quit shortcut

`Cmd+Q` (macOS) or `Ctrl+Q` (Windows/Linux) defaults to **Hold** mode: hold for 1.2 seconds or press twice within 500 ms. Change this in **Settings → General → Confirmations → Quit shortcut** to **Direct** or **Double press**. Quitting from the application menu always exits immediately.
