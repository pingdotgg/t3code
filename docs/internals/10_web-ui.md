# Web UI

## Primitives

Controls come from [`components/ui`](../../apps/web/src/components/ui), and those exports own
their look. Pick a `variant` or `size`; do not restyle one with `className`. If none fits and the
look is a generic concept, add a variant to the component; a look that belongs to one feature stays
in that feature's own component, not in `components/ui`. Layout classes (width, flex, margin,
position) belong on the parent. `shadcn/no-restyle` fails lint on violations.

Don't style a raw `<button>`, `<input>`, `<select>`, or `<textarea>` to look like a control a
primitive provides. Raw elements are right when the element isn't that control: semantic rows, tabs,
resize handles, swatches, editor surfaces, anything whose behavior or geometry differs by design.

## Styles

Style with Tailwind classes in the component that renders the element.

- Global CSS, in [`index.css`](../../apps/web/src/index.css) or any other stylesheet, is only for
  what classes on the owning component can't express: generated Markdown or imperative DOM, custom
  elements and shadow roots, animations, runtime theme variables, and browser or Electron
  integration.
- No `style={{ ... }}` or inline `<style>` for static values a class covers. Values computed at
  runtime are fine.
- Theme-only rules use `@variant dark` and `@variant light`, not `.dark` selectors.

## Text direction

Names, titles and comments can be right to left in any interface language. `truncate`,
`line-clamp-*`, tooltips, `Input` and `Textarea` already follow the first letter of their text, so a
call site is readable without a `dir`. Code and monospace text stay left to right.

- Set `dir="ltr"` on a path, file name, command or branch that is not monospace, in a field (a
  search over them too) or cut off on screen. Otherwise a right-to-left folder name moves the file
  name in front of it.
- Set `dir="auto"` on cut-off text that people or agents write. The default is only a fallback
  there: on right-to-left text Safari draws its ellipsis over the first letters. A file name alone in
  a narrow spot, such as a tab, also uses `auto`, or its first word is what gets cut. A wrapped
  tooltip has no ellipsis and needs nothing, nor do `Input` and `Textarea`.

Set `dir={textDirection(text)}` where the first letter is a poor guide or the default does not reach:

- Thread, issue and pull request titles, which often open with an English term. `textDirection` goes
  by most of the words.
- A name inside a longer line, as in "project · machine". Wrap it in `<bdi>` so it cannot reorder
  the text around it.
- Prose that wraps without a clamp.

A `dir` on the element or an ancestor below `<body>` turns the default off; `Input`, `Textarea` and
`TooltipPopup` only look at their own. A field's own side padding flips with its text, so space
reserved for an icon beside it uses `pl`/`pr`, not `ps`/`pe`.

## Composition

The composer banners are the reference.

- [`ComposerBanner.tsx`](../../apps/web/src/components/chat/ComposerBanner.tsx) exports one object
  of small slots. Slots own their classes, take `className`, and spread the rest of their props,
  merging classes with `cn`. Variants and density are props on `Root`. A slot that needs a control
  renders `Button`.
- [`ComposerBannerStack.tsx`](../../apps/web/src/components/chat/ComposerBannerStack.tsx) composes
  the slots and owns only stack behavior: priority, expand and collapse, dismiss transitions.
- [`ComposerSurface.tsx`](../../apps/web/src/components/chat/ComposerSurface.tsx) owns the
  composer card's glass backdrop and outline, shifting glass painting onto `Main` only when an
  attached `ComposerBanner` (`[data-composer-banner-surface=attached]`) sits above the input.
  Context window usage renders inline inside
  [`ComposerControlsBar.tsx`](../../apps/web/src/components/chat/ComposerControlsBar.tsx) via
  [`ComposerContextUsage.tsx`](../../apps/web/src/components/chat/ComposerContextUsage.tsx)
  immediately left of the model picker (hidden when `unavailable`), and
  [`restingComposerControlsMeasurement.ts`](../../apps/web/src/components/chat/restingComposerControlsMeasurement.ts)
  includes its fixed outer width so trailing mode controls collapse or overflow cleanly.

Build new UI the same way. Compose or extend a component instead of copying its markup and classes.
When a call site repeats a treatment another one already uses, make it a variant or a slot on the
shared component. A new composer banner or notice uses the `ComposerBanner` slots.

## Handlers in large components

V8 gives every closure created in one render a single shared scope. A memoized handler keeps
the scope of the render that created it, and that scope holds the other memoized values of that
render. When handlers in one component change at different times, each keeps an older scope that
holds older handlers, and old renders, with their server config and thread data, stay in memory
for as long as the component is mounted. React Compiler's memoized closures do the same.

In large, long-lived components such as `ChatView` and `ChatComposer`, write handlers as plain
functions and wrap them with [`useStableCallback`](../../apps/web/src/hooks/useStableCallback.ts)
only where they leave the component: props, hook dependency arrays, and effect or memo bodies.
Calls inside the component keep the plain function, so work that resumes after an `await` still
acts on the render it started in. A function that a child calls during render, or after an
`await`, comes from a module-level factory memoized on its inputs, so its closure keeps only
those inputs.

## React Compiler

The compiler memoizes a component or hook only when it can prove the code follows React's rules.
Anything it can't prove, such as reading a ref during render or calling `setState` from an effect,
makes it skip the whole function without a build error. Lint reports each skip as a
`react(...)` warning with the note "React Compiler skipped optimizing this component or hook".

Every file under `apps/web/src` must compile. Lint makes those rules errors there, and
`t3code/no-manual-memo` rejects `useMemo` and `useCallback`, which the compiler makes redundant;
no upstream rule bans them outright. It also rejects `"use memo"`. The compiler withholds a cache
scope when a value reaches plain function calls on both sides of a hook call. A `"use memo"`
helper forces one, but hides the ordering problem. Fix the order instead: plain uses of a value go
before the hook, or the helper is inlined. A `use*` helper that calls no hook is compiled as a
plain function and caches nothing, so a derived-value helper reads its source hook itself instead
of taking the value as an argument. `t3code/no-hookless-use-function` rejects a `use*` function
that calls no hook. Lint misses some bailouts, notably `try` with `finally` and
`throw` inside `try`, so [`reactCompilerCoverage.test.ts`](../../apps/web/src/reactCompilerCoverage.test.ts)
compiles every file and fails on any skip. Async handlers rarely need `try`: an
atom command settles into a result, so cleanup can follow the `await`. `useStableCallback` still
marks handlers that leave a large component, as described above.

## Desktop child windows

Desktop tool and pop-out windows (`/git-history.html`, `/right-panel.html`, `/terminal-drawer.html`)
are same-origin, sandboxed `BrowserWindow`s (`outlivesOpener: false`) without a preload script,
`<webview>` tag, or Node access. Their React trees portal from the main renderer, sharing the
existing environment connections, atom registry, Zustand stores, and permission checks without
adding child windows to `DesktopIpc`'s main-window sender check.

```mermaid
flowchart LR
  Main["Main renderer"] -->|React portal| History["Git history & diff review"]
  Main -->|React portal| RightPanel["Popped-out right panel"]
  Main -->|React portal| Terminal["Popped-out terminal drawer"]
  RightPanel <-->|JPEG stream + input IPC| Guest["Main-window webview guest"]
  Main <-->|Scoped RPC| Server["Selected environment"]
```

- **Popup allowlist & navigation lock**: `matchChildToolWindow` admits only the static HTML hosts
  on the app's origin with their exact frame names (`git-history-*`, `popout-right-panel`,
  `popout-terminal-drawer`). Initial load is permitted; subsequent navigations, redirects,
  secondary window opens, and `about:blank` are denied.
- **Child-document isolation**: Wrap child-window portals in `PortalContainerProvider` with the
  child document's `body` and a local `SharedTooltipProvider` so Base UI menus, popovers, selects,
  dialogs, and tooltips stay in the window that opened them. Sync root theme classes/styles and
  stylesheets via `MutationObserver`, load Ghostty's `Symbols Nerd Font Mono` into `childDoc.fonts`,
  and resolve terminal theme/listeners against `mount.ownerDocument`.
- **Class checks across windows**: Nodes parsed in a child window, its events, and sometimes its shadow
  roots belong to that window's classes, so a plain `instanceof Element` or `instanceof ShadowRoot`
  can fail. Use `isElementOfAnyWindow()` and `isShadowRootOfAnyWindow()` from `~/lib/ownerWindow`.
- **Clipboard follows the focused window**: Chromium rejects clipboard calls from an unfocused
  document, and portaled handlers run in the main window. Child windows call
  `registerClipboardWindow`; copy through `useCopyToClipboard` helpers or `clipboardNavigator()`,
  never the global `navigator.clipboard`.
- **Pierre shadow-root CSS**: Moving Pierre's elements into another document drops their
  constructed core stylesheet; `StyledDiffCodeView` and the history viewer prepend `wrapCoreCSS()`
  into the shadow root on cross-document mount/update.
- **Built-in Browser in popped-out panels**: `<ElectronBrowserHost>` keeps `<HostedBrowserWebview>`
  mounted behind the main window at the popped-out slot's dimensions (`hostedInChildWindow: true`)
  while `PopoutBrowserMirror` streams changed guest frames to `PopoutBrowserCanvas` and forwards
  pointer, wheel, keyboard, and clipboard inputs—preserving guest page state across pop-out and
  dock-back without reloading.
- **Bounds, display fallback & native foreground reveal**: `DesktopAppSettings` persists bounds and
  maximized state for pop-outs (`rightPanel`, `terminalDrawer`) and Git tool windows (`gitWindow`,
  `gitDiffWindow`), validating saved rectangles against `Electron.screen.getAllDisplays()` so
  disconnected external monitors fall back safely to visible bounds (inline mode for pop-outs on
  startup; default centered window bounds for Git tool windows). Re-opening an already-open Git or
  DiffReview window invokes `window.desktopBridge.revealChildWindow({ frameName })` so the main
  process restores minimized state and raises the `BrowserWindow` to the OS foreground without
  remounting or losing active tab, filters, selection, or scroll state.
- **Git tool window specifics**: Opened via the `Git` button, `Alt+9` (`git.toggleWindow`, Desktop
  only), or Command Palette, each `[environmentId, cwd]` has at most one Git tool window
  (`git-history-*`, 3 tabs: `Local Changes`, `Log` 4-pane layout, `Console`) and one standalone
  `DiffReview` window (`git-history-diff-*`). Both inline preview and standalone `DiffReview` render
  full-file diffs (`expandUnchanged: true` by default via `git.history.fileContents`, capping blob
  hydration at 2 MB per side) and auto-scroll to the first changed hunk. Only the changed hunks show
  until the contents arrive or if they fail to load. Never pass `expandUnchanged` to `CodeView` for a
  partial diff without `loadDiffFiles`: it throws and takes down the whole window. Reads require
  `AuthFilesystemReadScope` and disable Git's lazy fetching; explicit `Fetch` uses a remote-tracking
  refspec so custom repository fetch mappings cannot move local branches, while mutations require
  `AuthSourceControlWriteScope`, serialize per checkout via `withGitCheckoutLease`, and redact
  credentials from `Console` entries.
