# Panel widgets

> Panel widgets are in preview. Start the T3 Code server with `T3CODE_FEATURE_FLAGS=panel_widgets` to give agents the widget tools. They show in the web and desktop apps.

Ask an agent for a widget that stays beside your work, such as "a widget that follows `build/status.json`" or "show my benchmark results in the right panel". The agent writes a small page, and T3 Code keeps it in the right panel for every thread of the project. The thread you ask in needs **Full access** (see [Permission modes](./permission-modes.md)) and must not be in plan mode.

To open it, choose **Widgets** from the right panel's **+** menu, or run **Show widgets** from the command palette.

## Keep it up to date

A widget can follow one JSON file in the project's folder. Whenever a script, a test run or an agent saves the file, the widget changes without a new turn. The page never reloads, and it keeps the last good data while the file is missing or half-written.

- The file must be inside the project's folder. Links that lead out of it are refused, and files in a separate worktree are not followed.
- The file can be up to 256 KB.
- A widget reads that file and runs no commands. Like other pages an agent makes, it can load content from the web.

Without a file, a widget shows what the agent last wrote.

## Change or remove a widget

Ask an agent in a **Full access** thread to change it. To delete it for the whole project, select the trash icon beside its title. A project can have up to 10 widgets.
