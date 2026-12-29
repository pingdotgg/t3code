# Code workbench and diffs

Inspect changes, browse workspace files, jump across definitions and usages, preview Markdown, and send line-specific references directly to your agent without leaving the thread.

## Code workbench

Open the **Code** workbench in the right panel (web and desktop) to browse files and review branch changes in one place:

- **View modes**: Switch between **In-Editor Review** (full file with inline diff markers and base-code peek), **Unified Diff** (stacked additions and deletions), **Pure Source** (clean file view), and **Markdown Preview** (for `.md`/`.mdx` files).
- **File tree & tabs**: Switch between **Changes** (working-tree and branch diff against the base ref) and **Files** (full workspace tree), open multiple file tabs, pin tabs, and toggle **Hide test files**.
- **Symbol navigation**: Hover for signatures and docs, click symbols for definitions and usages (filtered by imports, reads, writes, comments, changed files, production, or tests), and view Code Vision usage counts and blame authors.
- **QuickSearch (`Cmd/Ctrl+P`)**: Fuzzy-jump to any workspace file or search symbols and text across the repository (optionally scoped to changed files).

In [multi-repo projects](./multi-repo-projects.md), use the repository switcher at the top of the file tree to switch mounted repositories.

## Workspace files

Open files from agent file links, QuickSearch, or the file tree.

On web and desktop, a file link in the chat opens in a dialog, so the right panel keeps what it was showing. **Open in panel** moves the file beside the conversation, and folder links always open there. To open files in the panel every time, change **Settings → Chat → Open file links in**.

- Supports syntax-highlighted code/JSON, rendered and raw views for Markdown, HTML, CSV, and TSV, PDF previews, and ZIP browsing. Large files open automatically when the app and environment run on the same machine. If a remote file exceeds the preview download limit, select **Load anyway**.
- Files outside the workspace open read-only.
- Edits in standalone file previews save on their own. If an agent changes the same file while you edit it, Pipeline keeps both texts and asks which one to use.

## Line references and review comments

Click the `+` button in the editor gutter (or quote a base-code peek block) to insert a file/line reference directly into the composer. In pull request reviews, select lines in any diff to leave inline review comments.

## Diff settings

Configure defaults in **Settings → Diffs & pull requests**:

- **Diff layout**: Unified (stacked) or split (side-by-side) for pull request diffs.
- **Diff colors**: Standard or colorblind-friendly palettes.
- **Hide whitespace changes**: Ignore whitespace-only edits.
- **Default diff file state**: Expanded or collapsed by default.
- **Open pull requests and changes panels proactively**: Automatically open relevant panels when turns finish.
- **Open pull requests in Pipeline**: Open PR and local commit links inside Pipeline instead of an external browser (`Cmd/Ctrl+Click` always opens in your external browser).
