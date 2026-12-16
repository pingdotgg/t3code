# Custom editor command

**Open in editor** (the open-in picker, `Ctrl+O`, and file links in chat) can run a command you define, so terminal editors such as Neovim, Vim, Helix, or terminal Emacs, and wrapper scripts (for example, one that attaches to a tmux session), work like any built-in editor.

## Set it up

1. Open **Settings → Projects**, with no project selected, and find **Custom editor command** under **Open in editor**.
2. Enter the command with **one argument per line**. The first line is the program to run. Arguments with spaces need no quoting. Blank lines are ignored and each line is trimmed.
3. **Custom command** now appears in the open-in picker on web and desktop. Choose it there to make it your favorite, so `Ctrl+O` uses it.

Clear the setting to remove **Custom command** from the picker.

The setting is stored as `customEditorCommand` in the server's `settings.json`, as a list of strings:

```json
{ "customEditorCommand": ["ghostty", "-e", "nvim", "{path}"] }
```

The command runs on the machine that runs the T3 Code server, including when you connect from another computer. It isn't offered when the web app opens files on your own computer through remote editor links (for example, over SSH), and the mobile apps have no open-in picker. It runs without a shell, so paths with spaces, quotes, or `$` are passed as-is. To open a terminal editor, put your terminal emulator (ghostty, kitty, alacritty, wezterm…) in the command yourself.

## Placeholders

| Placeholder     | Value                                                      |
| --------------- | ---------------------------------------------------------- |
| `{path}`        | Absolute path of the file or folder being opened           |
| `{line}`        | Line number, when known                                    |
| `{column}`      | Column number, when known (only when a line is known)      |
| `{projectRoot}` | Workspace root of the thread or project, when there is one |

The first line can't contain a placeholder; until it is a plain program name or path, **Custom command** stays hidden. Other text in braces, such as `{foo}`, is passed through unchanged.

## When a value is missing

- A line that is **only** a placeholder with no value is dropped.
- A placeholder **inside** a longer argument, such as `+{line}` or `--root={projectRoot}`, becomes empty and the argument stays.

Dropping an argument shifts every later argument one position. That's safe for optional arguments at the end, like `{line}` and `{column}`. For arguments that must stay in a fixed position, use a form like `--flag={placeholder}`.

## Example: Neovim in tmux

This opens Ghostty and runs a script (`tmux-nvim-open`, which you write) that attaches to or creates a tmux session for the project and opens the file in Neovim at the line and column. The project root is passed as `--root=…` so it keeps its position even when there's no root:

```
ghostty
-e
tmux-nvim-open
--root={projectRoot}
{path}
{line}
{column}
```

Without a project root, the script receives `--root=` with an empty value. When there's no line, `{line}` and `{column}` are dropped, so the script receives just the root and path.

## Windows

The first line must point at an `.exe`. Commands that are `.cmd` or `.bat` scripts are not supported.
