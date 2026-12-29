# Split view

Show up to four threads side by side in one window: the thread you have open, plus up to three more in columns to its right. Each column has its own composer, so you can watch and answer several agents without switching threads.

Split view is available on desktop and web when the window is at least 1024px wide. Each column needs about 340px, and the main thread keeps more room while its right panel is open. Columns that don't fit are hidden, not closed, and come back when there is room again. The mobile app keeps its own layout.

## Opening a thread in split view

- **Header button**: choose the split view button (two columns) next to the panel toggles at the top right of the thread, then pick a thread. Type to search by title or project.
- **Sidebar**: hold `Alt` (`Option` on macOS) and click a thread.
- **Thread menu**: right-click a thread in the sidebar, or open its menu, and choose **Open in split view**.

Once three columns are open, opening another one replaces the rightmost column.

In a thread pop-out window, the header button opens other threads beside the pop-out's own thread, in that window. A thread shows in one window at a time, so the list leaves out threads the main window or another pop-out shows, and opening a thread in the main window closes its column in the pop-out. Closing the pop-out's own column closes the window and returns its thread to the main window. Columns in a pop-out close with it, and can't be dragged.

## Working in a column

- Click into a column to work there. Typing, sending, and keyboard shortcuts, including the panel shortcuts, act on the column you last clicked or focused.
- **Move to main view** (the arrow in a column's header) opens that thread as the main thread. The thread you had open takes its place in the column, so nothing closes.
- **Close split pane** (the `×`) closes the column. The thread itself is not changed.
- Drag the line between two columns to resize them, or focus it and use the arrow keys. Double-click it to make every column the same width.

Every column is a full thread view: its header has the thread details toggle, terminal drawer, and right panel (diffs, files, browser preview, linked items and pull requests). Each column opens and closes its own panels. In a narrow column the thread details open as a popover instead of beside the chat, and when columns run short of room only the focused column keeps its right panel open.

Your columns and their widths are remembered in this browser or desktop app. They are not synced to other devices.

## Design notes

For contributors changing this feature.

- **Boundaries.** Web and desktop only. No server, contract, or mobile changes. State is per browser in `localStorage` (`t3code:split-view:v1`) via `apps/web/src/splitViewStore.ts`, holding scoped thread keys and column shares.
- **Layout.** `WorkspaceSplitHost` renders every pane; a thread pane is a hosted `ThreadRouteView` with a full `ChatView`. A target opens in at most one pane, so a thread never mounts twice, and its panel state (keyed by thread) is that pane's state.
- **Pop-outs.** Each thread pop-out has its own layout (`createPopoutSplitViewStore`), provided through `SplitViewStoreContext`. Only the main window's layout is persisted and synced with the URL. The one-mount rule holds across windows: a pop-out's picker skips threads shown elsewhere, and a pop-out drops a pane whose thread the main window's layout takes. Pane drag measures the main window's host, so it is off in pop-outs.
- **Focus.** Only the focused pane's `ChatView` takes window-level shortcuts, paste-to-focus, focus restore, and the shared composer handle the command palette writes to; the others treat themselves as background (`unfocusedSplitPane` in `ChatView`). In a split, each pane mounts only its own thread's terminal drawer, so one terminal never mounts in two panes.
- **Fit.** `SplitThreadRow` measures its width and shows only the panes that fit (`fittingPaneCount`), keeping the rest stored. While the main view's right panel is open it marks itself with `data-split-right-panel-open` and its column claims more room.
- **Title bar.** While columns are open, `SplitViewActiveContext` pins the main view's window-corner controls to its own column instead of the window, where they would cover the rightmost column.
- **How we know it's right.** `splitViewStore.test.ts` covers opening, the cap, swapping, and resizing. `components/split/SplitView.browser.test.tsx` renders the app with a column open, types in it, moves it to the main view, and closes it, and checks that a column opens its own details card and right panel and that the panel shortcut follows the focused column.
