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

## Privacy mode

[`privacyMode.ts`](../../apps/web/src/privacy/privacyMode.ts) keeps the flag in this tab's
`sessionStorage` and reads it at module load, so a refresh never paints the real titles before the
flag applies. It is presentation state only and must not gate commands, routes, notifications or
data access. The inline script in `index.html` reads the same key before the first paint, then
`syncPrivacyModeDocumentAttribute` mirrors the flag onto `document.documentElement` as
`data-privacy-mode="on"`. Deleting the attribute restores the real text.

The mode is a pure CSS mask, not a string replacement. Components keep rendering the real strings;
they tag sensitive regions with a `data-privacy` marker while leaving generic UI chrome (actions,
counts, timestamps, model names, default branches like `main`/`origin/main`) sharp:

- `data-privacy="project"` on project/repository names, custom environment/machine labels, and
  checkout/worktree paths.
- `data-privacy="title"` on session, subagent, automation, thread-group, PR, and issue titles or
  identifiers, custom branch names (`isSensitiveBranchName`), right-panel entity tabs, hover cards,
  and tooltips.
- `data-privacy="message"` on user/assistant message bodies, folded previews, reasoning prose,
  thread error banners, subagent progress and result previews, proposed plans, tasks, pending
  questions, PR/issue descriptions and comments, draft/stash snippets, and bot memory/instructions.

`index.css` blurs marked elements with `filter` and `opacity` only, and resets nested
`[data-privacy] [data-privacy]` elements back to `filter: none; opacity: 1` so embedded chips do not
double-blur (except media inside `data-privacy="message"`, which keeps its stronger blur). Never
attach `data-privacy` to an element with `display: contents`—without a principal box, `filter` does
not apply. No rule changes box size, so toggling never reflows, moves the scroll position or changes
bubble heights, and the switch has no ongoing animation. Because the marker stays in the DOM, an
already-open toast, popover or tab masks and unmasks with the rest of the page.

Two non-DOM surfaces cannot be masked by CSS and stay explicit: document/window titles (including
popped-out thread windows in `ThreadPopoutHost`) omit project and thread titles while the mode is
on, and a system `Notification` body swaps in neutral copy instead of the thread title. Native HTML
`title` attributes also bypass CSS filters, so `MiddleTruncate` omits `title` on `data-privacy`
values while privacy mode is on. The app shell, composer, command palette, tool calls, diffs,
terminals, browser panes and keyboard shortcuts stay fully usable, and searches still match the real
underlying text. Other OS windows, detached previews and native mobile are outside the mode's scope.
