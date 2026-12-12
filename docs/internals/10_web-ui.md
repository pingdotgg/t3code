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

## Composition

The composer banners are the reference.

- [`ComposerBanner.tsx`](../../apps/web/src/components/chat/ComposerBanner.tsx) exports one object
  of small slots. Slots own their classes, take `className`, and spread the rest of their props,
  merging classes with `cn`. Variants and density are props on `Root`. A slot that needs a control
  renders `Button`.
- [`ComposerBannerStack.tsx`](../../apps/web/src/components/chat/ComposerBannerStack.tsx) composes
  the slots and owns only stack behavior: priority, expand and collapse, dismiss transitions.

Build new UI the same way. Compose or extend a component instead of copying its markup and classes.
When a call site repeats a treatment another one already uses, make it a variant or a slot on the
shared component. A new composer banner or notice uses the `ComposerBanner` slots.

## Building or porting UI

Compose before you style. In order: a `components/ui` export with a `variant` and `size`; a
feature slot set such as `SettingsSection`/`SettingsRow`, `ComposerBanner` or `ComposerControl`;
only then your own markup. Check the result on `/design-system` and under two surface styles from
the Appearance settings.

- Text takes a role (`<Text variant tone>`, or `text-title` … `text-micro`). Status is
  `StatusDot`, counts are `Badge`.
- A look that belongs to one feature stays in that feature's component. Never add a feature's
  variant to `components/ui` to pass lint; `t3code/no-new-ui-variants` names every new one.

### Surfaces

The surface styles repaint the `surface-*` utilities in [`index.css`](../../apps/web/src/index.css);
they can't repaint `bg-card border rounded-lg`. `t3code/no-raw-surface` flags those ingredients.

- A block is `surface-card rounded-card`; an opaque part inside a panel `surface-card-fill`; a
  panel `surface-panel`; a raised control `surface-raised`; an inset field `surface-well`; a tinted
  notice `surface-tint` or `Alert`; an overlay `surface-popover` or `surface-floating`.
- Radius is a token: `rounded-card`, `rounded-row`, `rounded-item`, `rounded-control`,
  `rounded-badge`, `rounded-kbd`, `rounded-pane`, or `rounded-full`.
- Shadows come from the surface, or `shadow-dialog` and `shadow-composer`. A divider is `border-t`
  or `border-b` with `border-divider`.

### Theme tokens

Token rules in `index.css` sit in three cascade layers after Tailwind's: `palette` (a theme's
colors), `roles` (contrast tiers derived from them) and `material` (surface styles). A later layer
wins on the same element whatever the specificity, so a surface style never needs `!important` to
beat a theme. A theme's recipe goes in `palette`, a derived tier in `roles`, a style's recipe in
`material`. Unlayered rules beat all three, so a component override stays unlayered, and so does
theme CSS a user imports. A component token that a theme or style must still replace goes in
`palette`, as in [`settingsShell.css`](../../apps/web/src/components/settings/settingsShell.css).

Colored labels (`text-primary`, `text-destructive` and the status `text-*-foreground` colors) clamp
their lightness in their `--text-color-*` keys, so fills and borders keep the theme's color: below
`--text-ceiling` in light, above `--text-floor` in dark. Hand-written CSS that colors a label, such
as a shadow root's, reads the `--text-color-*` key; `--color-*` is the unclamped fill color.
A surface that lifts off the canvas raises the floor instead of re-declaring the colors.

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

## Thread pop-out windows

A pop-out is an empty `about:blank` window that the main page draws into with a React portal
([`ThreadPopoutHost.tsx`](../../apps/web/src/components/ThreadPopoutHost.tsx)). It is not a second
client: the chat stays in the main page's React tree, so it shares that page's connections, atoms,
drafts and pending sends, and there is nothing to keep in sync between windows. The main window
shows a placeholder for a popped-out thread, so a thread has one editor, one terminal view and one
panel.

A pop-out shows one thread's whole workspace: header, thread details, terminal and right panel.
`ChatView` has three cases. The main window's chat follows the route and takes app-wide actions. A
pop-out's chat is pinned to its thread and draws the same workspace. A side chat leaves its panels
to its parent. A pop-out's panel leaves out the tabs that hold another conversation; they stay
stored for the thread's return. Code that opens such a tab checks `isThreadPoppedOut()` first and
opens the conversation's own page instead, or the click shows nothing.

A link to a side chat that has its own window depends on where the click was, so
`resolveThreadOpenRoute` takes that origin and never guesses it from focus. From a pop-out the
side chat is the destination, and the pop-out's router raises its window. From the main window the
link still opens the parent with the side chat's tab. A clicked quote is not a route question:
only the thread's own window can show it, so `openAssistantCitation` gives the quote to that
window from either origin and leaves the clicking window where it is.

The app has one router, and its location is what the main window shows. A pop-out gets a router
whose `navigate` asks for a place to be shown: in the window of the thread it names, or else in
the main window, which comes to the front. Nothing a pop-out does on its own thread changes the
route, so its quote links are kept in `threadPopoutStore`, not in the URL.

It is desktop only. All of the app's code runs in the main page, and Chromium stops the frames,
timers and resize observers of a page that is covered, minimized or in a background tab, which
freezes every pop-out that page draws. The desktop main process turns background throttling off
for the main window while a pop-out is open. A browser has no such switch.

The code runs in one window and the nodes live in another, so:

- The pop-out's document makes its nodes with the main document's `createElement` and similar
  methods, so nodes that React or a library makes stay instances of the main window's `Element`, and
  `instanceof` checks keep working. Markup parsed from `innerHTML` and events do not: a key pressed
  in a pop-out is a `KeyboardEvent` of that window. Key routing uses `isElementOfAnyWindow()`.
- The globals `window` and `document` are the main window's. Code a pop-out can show reads sizes,
  selection, focus and listeners from `useOwnerWindow()` or from an element's `ownerDocument`.
  A shortcut scope a pop-out registers passes its window as `view`.
- Two chats are mounted at once, each for a different checkout. A listener on the global `window`
  in code both can show makes a key in the main window act on the pop-out's thread. Listen on the
  owner window. A pop-out is not a background thread (`BackgroundThreadContext`): it is in the
  front of its own window.
- State that was one-per-app is one-per-window where a window acts on it: thread find, area focus
  (`workspaceFocus`) and the preview action bus.
- Every portal mounts in `usePortalContainer()`. The `components/ui` popups already do. A bare
  `createPortal(…, document.body)` opens in the main window.
- Toasts draw in the last active window if that window also holds any anchor. Root dialogs
  use `DialogWindow` to stay in the window that opened them and cancel when it closes.
  Each window hosts its own confirmation queue. A terminal close passes its window explicitly
  because focus can move while the app reads settings.
- `openThreadPopout` loads `ChatView` before it lists the window, and the host mounts it without
  `Suspense`. React can delay committing a suspended tree, and
  Tiptap destroys an editor that is not committed right after its first render. A lazy chat
  crashed the composer on the first pop-out of each launch.
- A desktop-hosted browser page is a webview in the main document, and Electron destroys a
  webview that moves. `BrowserSurfaceSlot` does not present it in a pop-out; it offers the way
  back instead.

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

## Lint ceilings

`t3code/no-raw-type-classes`, `t3code/no-styled-raw-controls`, `t3code/no-raw-surface` and
`t3code/no-new-ui-variants` freeze existing debt per file in
[`lint-ceilings.json`](../../lint-ceilings.json). A file's count must equal its ceiling, and a
`components/ui` file's variants must match its list, so headroom can't hide a new occurrence. After
you remove occurrences, merge main, or cherry-pick, run `vp run lint:ceilings`: it lowers each
entry to the file's count and deletes it at zero. It never raises an entry or adds a file or
variant, so a file over its ceiling, or one missing from the table, has to be fixed. Don't edit the
table by hand.

`vp run check:changed` runs `vp run lint:ceilings --check`, which compares the table with the last
pushed one (the parents of the commits no remote has) and fails on a raise or a new entry. CI's
shallow checkout can't make that comparison, so there only review catches a raise.
