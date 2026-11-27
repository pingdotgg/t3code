# Windows Single-Notification Background Banner Implementation Plan

> **For agentic workers:** Execute this plan task by task with a fresh
> implementer and a specification-plus-quality review after every task. Track
> progress with the checkbox steps below.

## User Request

### Requested result

Implement single-notification Windows background banner behavior in T3 Code: while T3 is not focused on Windows, maintain one Windows notification for the latest thread alert where each new alert replaces the previous notification and points to the thread that triggered it; clicking the notification or its action button opens that thread and clears the notification; the notification's action button reflects visiting/opening the thread ("Open thread") rather than dismissing it; bringing T3 to the foreground clears the notification without changing the currently viewed thread; and closing the notification (×) dismisses it without opening or switching threads.

### Explicit constraints

- Keep the existing foreground in-app popup behavior (bypassing Windows notifications when T3 is focused) unchanged.
- Scope the behavior changes to Windows background notification banners (notifications shown when T3 is not focused).
- Use `gpt-6.1-sol` (Sol 6.1) for Fresh Eyes code review.

### Accepted tradeoffs and residuals

- Earlier background Windows alerts are replaced when a newer alert arrives; the sidebar remains where all threads needing attention are viewed.

**Goal:** When T3 Code is unfocused on Windows, display at most one background Windows notification for the latest thread alert with an `"Open thread"` action button, replacing prior banners on each new alert, opening that thread and bringing T3 to the foreground on body or button click, clearing without changing threads on foreground focus, and dismissing without navigating when closed via `×`.

**Architecture:** Add a minimal, schema-validated `DesktopBridge` IPC contract (`showThreadNotification`, `dismissThreadNotification`, `onThreadNotificationActivate`) implemented by a scoped Electron main-process installer (`apps/desktop/src/ipc/methods/threadNotification.ts`) on `win32`. To work reliably with Electron `44.10.1`'s WinRT/COM notification stack (validated in Stage 2: `/home/dan/code/t3code/.worktrees/.the-usual-logs/windows-single-notification/load-bearing-ledger.md`), the installer sets a deterministic `app.setToastActivatorCLSID(...)` per AUMID, warms `Electron.Notification.isSupported()` at install, assigns each alert a short unique `id` (`t3a-<token>`, <= 16 chars) while closing the previous instance to maintain a single notification without Electron's reused-`id` pointer-shadowing bug, renders custom XML-escaped `toastXml` (`<toast launch="type=action&amp;action=0&amp;tag={id}">`, `<audio silent="true"/>`, single `<action activationType="foreground" arguments="type=action&amp;action=0&amp;tag={id}" content="{actionLabel}"/>`, no `scenario="reminder"` or Close button), settles `showThreadNotification` asynchronously on `'show'`/`'failed'`/pre-show dismissal (deferring `close()` until `'show'` if closed early), routes activations through `Notification.handleActivation` (with deduped instance `'click'` fallback and `lastFocusDismissed` preservation across focus clears), and reveals the main window using `ElectronWindow.reveal(window, { forceWindowsForeground: true })`. In `apps/web`, route Windows desktop background alerts through this bridge (reusing `m(msg("Open thread"))`) while preserving unread alerted thread counts for the taskbar badge, use `{ tag: "t3-thread-alert", silent: true, renotify: true, requireInteraction: false }` without `previous.close()` for standalone Windows browsers, and leave foreground in-app toasts plus macOS and Linux background notification behavior unchanged.

**Tech Stack:** TypeScript, Effect 4 (`effect/Effect`, `effect/Schema`, `effect/Option`), Electron `44.10.1` (`Notification`, `Notification.handleActivation`, `app.setToastActivatorCLSID`, `BrowserWindow`, `ipcMain`, `ipcRenderer`, `contextBridge`), React / TanStack Router (`apps/web`), Vitest via Vite+ (`vp test run`), `effect-tsgo`, `oxlint`, `oxfmt`, `knip`.

## Global Constraints

- Work only inside `/home/dan/code/t3-worktrees/t3code/t3-0dffd761-e03f8e37d646a042` on branch `t3/preload-finished-threads`.
- Prefix shell verification commands with `export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"` so Node 26 (`v26.13.0`) and `vp` (`v1.4.0`) resolve cleanly.
- Keep foreground in-app popup behavior (bypassing Windows notifications when T3 is focused) and all macOS/Linux background notification behavior unchanged.
- Reuse `apps/web`'s existing `m(msg("Open thread"))` translation (already translated in all 10 locales) instead of introducing duplicate desktop i18n keys.
- Follow `AGENTS.md` and `docs/internals/testing.md`:
  - Never run repo-wide `vp check`, `vp run -r test`, or `vp run -r typecheck`; use focused `vp test run`, package `typecheck`, `node apps/desktop/scripts/verify-preload-bundle.mjs`, and `vp run check:changed`.
  - Use `Effect.fn("...")` for reusable Effect functions; keep comments minimal (<= 4 lines, constraints/invariants only); satisfy `t3code/no-low-value-comments`, `t3code/require-disposable-render`, `knip`, and `oxfmt`.
  - Keep `apps/desktop/src/preload.ts` sandbox-safe (only `electron`, `./ipc/channels.ts`, and type imports; no Effect or Node imports).
  - Keep Windows notification `id` / `tag` at most 16 characters (`t3a-<token>` on Electron desktop; `"t3-thread-alert"` on standalone Windows browsers).
  - Keep IPC payload bounds tight (`title <= 200`, `body <= 350`, `actionLabel <= 64`) and sanitize/escape XML 1.0 characters in `toastXml` so worst-case XML stays well below Windows's 5 KB toast XML limit (`0x803E0115`; see `/home/dan/code/t3code/.worktrees/.the-usual-logs/windows-single-notification/reports/load-bearing-validator-lb5.md`).
  - Keep `DesktopBridge` additions optional (`?:`) so existing partial test stubs stay valid while `apps/desktop/src/preload.ts` implements all three methods.
  - Use structured logging (`Effect.logWarning`) on desktop notification failures.
  - Never call `notification.close()` synchronously inside Electron's `'close'` listener (`set_is_dismissed(true)` runs after `'close'` emits; see `/home/dan/code/t3code/.worktrees/.the-usual-logs/windows-single-notification/reports/load-bearing-validator-lb3.md`).
- **Standalone Windows browser surface boundary:** Standard Web `new Notification()` outside a Service Worker throws `TypeError` if `actions` is passed, and `apps/web` has no Service Worker. On standalone Windows browsers (`!window.desktopBridge`), pass `{ tag: "t3-thread-alert", silent: true, renotify: true, requireInteraction: false }` without calling `previous.close()` on replacement (eliminating Chromium/Firefox's injected `"Close"` button and `SuppressPopup`/close-before-show races; see `/home/dan/code/t3code/.worktrees/.the-usual-logs/windows-single-notification/reports/load-bearing-validator-lb7.md`), clear on body click / `window` `focus` / `visibilitychange`, and handle `×` close with strict object-identity guards without navigating. Full `"Open thread"` button support is delivered via the Electron Windows main-process `Notification` path.
- **Live Windows verification residual:** Because this environment runs Linux, live Windows 11 shell rendering, Action Center timing, and foreground-lock behavior are unexecuted on this host (recorded in Stage 2 validator `BLOCKED ACTION` notes) and rely on exact Electron `v44.10.1`, Chromium, and Firefox C++ source proofs.

## File Responsibilities

- `packages/contracts/src/ipc.ts`: Define `DesktopThreadNotificationSchema` (`title <= 200`, `body <= 350`, `actionLabel <= 64`), `DesktopThreadNotification`, `DesktopThreadNotificationDismissSchema` (`{ reason?: "focus" | "dismiss" }`), `DesktopThreadNotificationDismiss`, `DesktopThreadNotificationResultSchema` (`"shown" | "suppressed" | "unsupported"`), `DesktopThreadNotificationResult`, `DesktopThreadNotificationActivation`, and optional `DesktopBridge` methods `showThreadNotification`, `dismissThreadNotification`, and `onThreadNotificationActivate`.
- `packages/contracts/src/ipc.test.ts`: Unit-test `DesktopThreadNotificationSchema`, `DesktopThreadNotificationDismissSchema`, and `DesktopThreadNotificationResultSchema` validation boundaries (valid payloads, empty body allowed, max-length rejection, blank title/actionLabel rejection, dismiss reason literals).
- `apps/desktop/src/ipc/channels.ts`: Define `SHOW_THREAD_NOTIFICATION_CHANNEL`, `DISMISS_THREAD_NOTIFICATION_CHANNEL`, and `THREAD_NOTIFICATION_ACTIVATE_CHANNEL`.
- `apps/desktop/src/preload.ts`: Expose `showThreadNotification`, `dismissThreadNotification`, and `onThreadNotificationActivate` (with runtime payload guard on activation events) on `desktopBridge`.
- `apps/desktop/src/electron/ElectronWindow.ts`: Extend `ElectronWindow.reveal` with optional `options?: { readonly forceWindowsForeground?: boolean }` so Windows toast activation invokes T3 Code's `activateWindowsForeground` + lazy `ensureWindowsForegroundFocus().focus(...)` UIA fallback without requiring a prior `prepareReveal()` call.
- `apps/desktop/src/electron/ElectronWindow.test.ts`: Extend unit tests to verify `reveal(window, { forceWindowsForeground: true })` runs Windows foreground activation and UIA fallback without a prior `prepareReveal()` while preserving existing default `reveal(window)` behavior.
- `apps/desktop/src/ipc/methods/threadNotification.ts`: Export pure XML/argument helpers (`buildWindowsThreadToastXml`, `parseWindowsThreadNotificationTag`) and scoped Electron main-process installer `installThreadNotification()` implementing deterministic `setToastActivatorCLSID` per AUMID, eager `isSupported()` warmup, single active notification replacement with unique short `id` (`t3a-<token>`), async `'show'`/`'failed'`/pre-show-dismissal IPC settlement, deferred `close()` when dismissed before `'show'`, `Notification.handleActivation` + deduped instance `'click'` activation with `lastFocusDismissed` preservation across focus clears, `ElectronWindow.reveal(..., { forceWindowsForeground: true })`, `userCanceled` vs `timedOut` close semantics, and `browser-window-focus` / `before-quit` / finalizer cleanup.
- `apps/desktop/src/ipc/DesktopIpcHandlers.ts`: Register `yield* installThreadNotification()` alongside `installNotificationBadge()`.
- `apps/desktop/src/ipc/methods/threadNotification.test.ts`: Unit-test XML escaping/sanitization/size safety and every main-process lifecycle behavior (schema rejection, CLSID + warmup, async `'show'`/`'failed'` settlement, pre-`'show'` close deferral preventing ghost toasts, unique-`id` replacement and stale-event suppression, `Notification.handleActivation` + instance `'click'` activation & deduplication, focus-before-activation race preserving `lastFocusDismissed` vs explicit dismiss superseding it, `forceWindowsForeground: true` reveal, `userCanceled` vs `timedOut` Action Center retention, non-win32 / unsupported / focused suppression, quit & scope disposal cleanup).
- `apps/web/src/threadNotifications.ts`: Export `WINDOWS_THREAD_NOTIFICATION_TAG = "t3-thread-alert"` and `isWindowsNotificationClient(platform?: string): boolean` reading `window.desktopBridge?.getClientPlatform() ?? navigator.platform`.
- `apps/web/src/components/ThreadNotificationCoordinator.logic.ts`: Add pure helpers `buildDesktopThreadNotification` (slice-before-trim normalization to `200`/`350`/`64` chars) and `createWindowsThreadNotificationTracker` (single active notification target + distinct unread alerted thread keys for taskbar badge count + hide/remove-environment/clear transitions).
- `apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts`: Unit-test `buildDesktopThreadNotification` (including trailing-space-after-slice boundary) and `createWindowsThreadNotificationTracker`.
- `apps/web/src/components/ThreadNotificationCoordinator.tsx`: Wire Windows Electron bridge path (`showThreadNotification`, `dismissThreadNotification({ reason: "focus" | "dismiss" })`, `onThreadNotificationActivate`), Windows standalone browser single-tag fallback (`tag: "t3-thread-alert", silent: true, renotify: true, requireInteraction: false` without calling `previous.close()` on replacement, with strict object-identity `"close"` listener), `visibilitychange` foreground clear, async generation guards, and preserve foreground in-app toasts and non-Windows macOS/Linux behavior.
- `apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts`: Extend real-browser coordinator tests to verify Windows Electron single-notification lifecycle (including focus vs explicit dismiss reasons and `"unsupported"`/`"suppressed"` outcomes), Windows browser fallback lifecycle (`renotify: true`, no `previous.close()` on replacement, identity-guarded `"close"`, `visibilitychange` focus clear), foreground in-app popup preservation, and non-Windows preservation.

---

### Task 1: Shared contracts, desktop IPC channels, and preload bridge

**Files:**

- Modify: `packages/contracts/src/ipc.ts:5` and `packages/contracts/src/ipc.ts:1085-1105`
- Create: `packages/contracts/src/ipc.test.ts`
- Modify: `apps/desktop/src/ipc/channels.ts:1-6`
- Modify: `apps/desktop/src/preload.ts:120-130`

**Interfaces:**

- Consumes: `EnvironmentId`, `ThreadId`, `TrimmedNonEmptyString` from `packages/contracts/src/baseSchemas.ts`; `DesktopBridge` in `packages/contracts/src/ipc.ts`; `IpcChannels` in `apps/desktop/src/ipc/channels.ts`.
- Produces:
  - `DesktopThreadNotificationSchema` & `DesktopThreadNotification` (`{ environmentId: EnvironmentId; threadId: ThreadId; title: string (trimmed non-empty, max 200); body: string (max 350); actionLabel: string (trimmed non-empty, max 64) }`)
  - `DesktopThreadNotificationDismissSchema` & `DesktopThreadNotificationDismiss` (`Schema.UndefinedOr(Schema.Struct({ reason: Schema.optionalKey(Schema.Literals(["focus", "dismiss"])) }))`)
  - `DesktopThreadNotificationResultSchema` & `DesktopThreadNotificationResult` (`"shown" | "suppressed" | "unsupported"`)
  - `DesktopThreadNotificationActivation` (`{ environmentId: EnvironmentId; threadId: ThreadId }`)
  - `SHOW_THREAD_NOTIFICATION_CHANNEL = "desktop:show-thread-notification"`
  - `DISMISS_THREAD_NOTIFICATION_CHANNEL = "desktop:dismiss-thread-notification"`
  - `THREAD_NOTIFICATION_ACTIVATE_CHANNEL = "desktop:thread-notification-activate"`
  - Optional `DesktopBridge` methods `showThreadNotification`, `dismissThreadNotification(input?: DesktopThreadNotificationDismiss)`, `onThreadNotificationActivate` implemented in `apps/desktop/src/preload.ts`.

- [ ] **Step 1: Write the failing behavioral test**

Create `packages/contracts/src/ipc.test.ts` testing:

1. `DesktopThreadNotificationSchema` accepts valid payloads including empty `body`, trims `title` and `actionLabel`, and rejects blank `environmentId`/`threadId`/`title`/`actionLabel` as well as `title.length > 200`, `body.length > 350`, and `actionLabel.length > 64`.
2. `DesktopThreadNotificationDismissSchema` accepts `undefined`, `{}`, `{ reason: "focus" }`, `{ reason: "dismiss" }`, and rejects unknown `reason` values.
3. `DesktopThreadNotificationResultSchema` accepts `"shown"`, `"suppressed"`, `"unsupported"`, and rejects unknown literals.

- [ ] **Step 2: Run the test and verify the intended failure**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run packages/contracts/src/ipc.test.ts
```

Expected: FAIL because `DesktopThreadNotificationSchema`, `DesktopThreadNotificationDismissSchema`, and `DesktopThreadNotificationResultSchema` are not yet exported from `packages/contracts/src/ipc.ts`.

- [ ] **Step 3: Add the minimal production implementation**

1. In `packages/contracts/src/ipc.ts`:
   - Import `ThreadId` alongside `EnvironmentId`, `PortSchema`, `TrimmedNonEmptyString` from `./baseSchemas.ts`.
   - Export `DesktopThreadNotificationSchema` (max lengths `200`, `350`, `64` per `LB-5` 5 KB XML safety budget), `DesktopThreadNotification`, `DesktopThreadNotificationDismissSchema`, `DesktopThreadNotificationDismiss`, `DesktopThreadNotificationResultSchema`, `DesktopThreadNotificationResult`, and `DesktopThreadNotificationActivation`.
   - Add optional `showThreadNotification?`, `dismissThreadNotification?`, and `onThreadNotificationActivate?` methods to `DesktopBridge` right after `onNotificationBadgeClear`.
2. In `apps/desktop/src/ipc/channels.ts`, export `SHOW_THREAD_NOTIFICATION_CHANNEL`, `DISMISS_THREAD_NOTIFICATION_CHANNEL`, and `THREAD_NOTIFICATION_ACTIVATE_CHANNEL`.
3. In `apps/desktop/src/preload.ts`, implement all three methods on `desktopBridge` (`satisfies DesktopBridge`) using `ipcRenderer.invoke`, `ipcRenderer.on`, and `ipcRenderer.removeListener` with runtime validation on `onThreadNotificationActivate` checking `target` is a non-null object with string `environmentId` and `threadId`.

- [ ] **Step 4: Run the focused test**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run packages/contracts/src/ipc.test.ts
```

Expected: PASS.

- [ ] **Step 5: Refactor while green**

Verify `packages/contracts/src/ipc.ts` exports have zero unused symbols for `knip` (note: `DesktopThreadNotificationDismiss` and all schemas are consumed in Tasks 1–3) and `apps/desktop/src/preload.ts` contains no disallowed imports.

- [ ] **Step 6: Run impacted-test verification**

Impacted surfaces: `@t3tools/contracts` schema tests and typecheck, `@t3tools/desktop` preload bundle verification and typecheck (because `DesktopBridge`, `channels.ts`, and `preload.ts` changed).

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run packages/contracts/src/ipc.test.ts apps/desktop/scripts/verify-preload-bundle.test.mjs && vp run --filter @t3tools/contracts typecheck && vp run --filter @t3tools/desktop build && node apps/desktop/scripts/verify-preload-bundle.mjs && vp run --filter @t3tools/desktop typecheck
```

Expected: PASS.

- [ ] **Step 7: Commit the task**

```bash
git add packages/contracts/src/ipc.ts packages/contracts/src/ipc.test.ts apps/desktop/src/ipc/channels.ts apps/desktop/src/preload.ts
git commit -m "feat(contracts,desktop): add Windows thread notification IPC bridge"
```

---

### Task 2: Windows foreground reveal support and Electron main-process single thread notification installer

**Files:**

- Modify: `apps/desktop/src/electron/ElectronWindow.ts:123-125` and `apps/desktop/src/electron/ElectronWindow.ts:284-347`
- Modify: `apps/desktop/src/electron/ElectronWindow.test.ts`
- Create: `apps/desktop/src/ipc/methods/threadNotification.ts`
- Modify: `apps/desktop/src/ipc/DesktopIpcHandlers.ts:6` and `apps/desktop/src/ipc/DesktopIpcHandlers.ts:91-96`
- Create: `apps/desktop/src/ipc/methods/threadNotification.test.ts`

**Interfaces:**

- Consumes: `DesktopThreadNotificationSchema`, `DesktopThreadNotificationDismissSchema`, `DesktopThreadNotificationResultSchema`, `DesktopThreadNotificationActivation`, `DesktopThreadNotificationResult` from `@t3tools/contracts`; `DesktopIpc.DesktopIpc`, `DesktopIpc.makeIpcMethod` from `../DesktopIpc.ts`; `DesktopEnvironment.DesktopEnvironment` (optional or via `appUserModelId`) or `ElectronApp.ElectronApp` from `../../electron/ElectronApp.ts`; `ElectronWindow.ElectronWindow` from `../../electron/ElectronWindow.ts`; `HostProcess.Platform` from `@t3tools/shared/HostProcess`; channels from `../channels.ts`.
  _(Note: confirm `DesktopEnvironment.DesktopEnvironment` is already in `installDesktopIpcHandlers`'s provided environment in `main.ts` / `DesktopApp.ts` so `DesktopApp.test.ts` needs no new layer stubs; if not, select CLSID from `Electron.app.isPackaged` without adding a new service dependency.)_
- Produces:
  - `ElectronWindow.reveal(window, options?: { readonly forceWindowsForeground?: boolean })` in `apps/desktop/src/electron/ElectronWindow.ts`
  - `buildWindowsThreadToastXml({ id, title, body, actionLabel }): string` and `parseWindowsThreadNotificationTag(rawArguments: string): string | null` and `installThreadNotification` in `apps/desktop/src/ipc/methods/threadNotification.ts`, registered in `installDesktopIpcHandlers()`.

**Corrected Design Decisions (from Stage 2 Load-Bearing Validation `LB-1` through `LB-5`):**

1. **Deterministic COM Toast Activator CLSID & startup warmup (`LB-2`, `LB-5`):** On `win32` during `installThreadNotification()`, call `Electron.app.setToastActivatorCLSID?.(clsid)` with a fixed deterministic GUID (distinct fixed GUIDs for packaged vs dev builds, formatted with braces `{...}` per `SetAppToastActivatorCLSID`) BEFORE calling `Electron.Notification.isSupported()`, warming `NotificationPresenterWin` and `RegisterActivator()` ahead of the first alert instead of racing at `BEST_EFFORT` with random GUIDs.
2. **Custom `toastXml` + unique short per-alert `id` (`LB-1`, `LB-2`, `LB-3`):**
   - Assign each alert a short unique `id` `t3a-${token}` (<= 16 chars; e.g., `t3a-1`, `t3a-2`, ...), avoiding Electron `v44.10.1`'s `NotificationPresenter::notifications_` pointer-ordered `tag` collision and WinRT same-tag close/show races.
   - Generate XML-1.0-sanitized, XML-escaped `toastXml`:
     - `<toast launch="type=action&amp;action=0&amp;tag=${id}">`
     - `<visual><binding template="ToastGeneric"><text>${escapedTitle}</text>` plus `<text>${escapedBody}</text>` only when `body` is non-empty `</binding></visual>`
     - `<audio silent="true"/>`
     - `<actions><action activationType="foreground" arguments="type=action&amp;action=0&amp;tag=${id}" content="${escapedActionLabel}"/></actions>`
     - `</toast>` (no `scenario="reminder"`, no system `Close`/`Dismiss` button).
   - Escape `&`, `<`, `>`, `"`, `'` and strip invalid XML 1.0 control characters (`[\u0000-\u0008\u000B\u000C\u000E-\u001F]`).
3. **Async `show()` settlement & pre-`'show'` close deferral (`LB-3`, `LB-5`):**
   - Each `ActiveThreadNotification` tracks `{ id, token, target, notification, shown: boolean, pendingClose: boolean, superseded: boolean, activated: boolean, settleShow: (result) => void }`.
   - `SHOW_THREAD_NOTIFICATION_CHANNEL` returns an `Effect.callback<DesktopThreadNotificationResult>` that resolves on the first of:
     - `'show'`: sets `entry.shown = true`; if `entry.pendingClose` (dismissed/focused/replaced before `'show'`), calls `closeNotificationSafely(notification)` immediately and settles `"suppressed"`; otherwise settles `"shown"`.
     - `'failed'`: logs structured warning via `Effect.logWarning`, clears `active`/`lastFocusDismissed` if matching, and settles `"unsupported"` (if `'failed'` arrives after `'show'`, still logs warning and clears `active`).
     - Pre-`'show'` focus/dismiss/replacement: sets `entry.pendingClose = true` (do NOT call `notification.close()` before `'show'`, avoiding Electron's `Hide(nullptr)` zombie toast bug) and settles the pending IPC callback as `"suppressed"`.
   - When `entry.shown === true`, closing calls `closeNotificationSafely(notification)` once (guard with `closed: boolean` so `close()` is never invoked twice or synchronously inside `'close'`).
4. **Activation via `Notification.handleActivation` + deduped instance `'click'` & focus-vs-click race (`LB-1`, `LB-2`, `LB-4b`):**
   - On `win32`, register `Electron.Notification.handleActivation?.((details) => ...)` during `installThreadNotification()` (and replace with a no-op handler on finalizer disposal so disposed scopes never retain stale callbacks).
   - `parseWindowsThreadNotificationTag(details.arguments)` extracts the `tag` query param (e.g. `t3a-1`). On activation, look up the entry matching `id === tag` across `active` and `lastFocusDismissed`.
   - Also attach `notification.on("click", () => activateEntry(entry))` and `notification.on("action", () => activateEntry(entry))` as deduped fallbacks.
   - `activateEntry(entry)`: ignores if `entry.superseded || entry.activated`; marks `entry.activated = true`; clears `active` and `lastFocusDismissed` if matching; closes the notification safely (deferred if pre-`'show'`); sends `THREAD_NOTIFICATION_ACTIVATE_CHANNEL` with `entry.target` to `electronWindow.main` BEFORE calling `electronWindow.reveal(window.value, { forceWindowsForeground: true })` (fixing `LB-4a`).
5. **Focus clear vs explicit supersede (`LB-3`, `LB-4b`, and Stage 2 confirmed renderer race fix):**
   - `dismissCurrent(mode: "focus" | "dismiss")`:
     - In `"focus"` mode (`app.on("browser-window-focus", ...)` and `DISMISS_THREAD_NOTIFICATION_CHANNEL` with `reason: "focus"`): if `active` exists, moves `active` into `lastFocusDismissed` (do NOT mark `superseded = true`), clears `active = null`, and closes `active.notification` (or marks `pendingClose = true` if pre-`'show'`). Does NOT emit `THREAD_NOTIFICATION_ACTIVATE_CHANNEL`. Because `Notification.handleActivation` fires independently of `delegate_`, an in-flight toast activation arriving right after `browser-window-focus` still finds `lastFocusDismissed` by `id` and opens the thread!
     - In `"dismiss"` mode (replacement in `show`, `DISMISS_THREAD_NOTIFICATION_CHANNEL` with `reason: "dismiss"` or omitted, focused-window suppression during `show`, `before-quit`, scope finalizer): marks both `active` and `lastFocusDismissed` as `superseded = true`, clears both, and closes `active.notification` (or marks `pendingClose = true` if pre-`'show'`).
   - `'close'` handler: ignore `details?.reason === "timedOut"` so the strong `Notification` reference stays in `active` and a later focus/dismiss/replacement calls `notification.close()` -> `RemoveGroupedTagWithId` to clear Action Center; on `userCanceled` / `applicationHidden` (or other non-`timedOut` close), clear `active` if `active?.token === token` without calling `close()` synchronously inside `'close'` and without activating.
6. **Windows foreground reveal (`LB-4a`):**
   - In `apps/desktop/src/electron/ElectronWindow.ts`, extend `reveal` signature to `(window: Electron.BrowserWindow, options?: { readonly forceWindowsForeground?: boolean }) => Effect.Effect<void>`.
   - Compute `const forceWindowsForeground = platform === "win32" && (captureRevealWindows.delete(window.id) || options?.forceWindowsForeground === true);`.
   - When `forceWindowsForeground` is true and UIA fallback runs (`shellHostedForeground` or `activateWindowsForeground` failed and window is still not foreground), call `ensureWindowsForegroundFocus().focus(windowsForegroundFocusTarget(window)).catch(() => false)` so UIA fallback works even without a prior `prepareReveal()`.

- [ ] **Step 1: Write the failing behavioral tests**

1. Extend `apps/desktop/src/electron/ElectronWindow.test.ts` with a test proving `reveal(window, { forceWindowsForeground: true })` on `win32` calls `app.focus()`, `window.show()`, `window.moveTop()`, `activateWindowsForeground(...)`, and falls back to `startWindowsForegroundFocusThread().focus(...)` on `ApplicationFrameWindow` / activation failure **without** calling `prepareReveal()` first, while default `reveal(window)` without `prepareReveal()` does not call `activateWindowsForeground`.
2. Create `apps/desktop/src/ipc/methods/threadNotification.test.ts` covering:
   - `buildWindowsThreadToastXml` escapes XML special characters (`& < > " '`), strips invalid XML 1.0 control chars, omits empty `<text>` when `body === ""`, sets `<toast launch="type=action&amp;action=0&amp;tag=...">`, `<audio silent="true"/>`, single `<action activationType="foreground" ... content="Open thread"/>`, contains no `scenario="reminder"` or Close/Dismiss button, and stays well under 5,120 bytes even at max schema field lengths (`200`/`350`/`64` chars of `&`).
   - `parseWindowsThreadNotificationTag` extracts `tag` from `type=action&action=0&tag=t3a-1` and returns `null` for empty/unrelated strings.
   - `installThreadNotification()` on `win32`:
     - Calls `app.setToastActivatorCLSID` with a valid braced GUID before `Notification.isSupported()` warmup.
     - Rejects invalid IPC payloads via Effect `Schema`.
     - Async `'show'` settlement: IPC resolves `"shown"` only once `'show'` fires; constructs `Electron.Notification` with short unique `id` (`t3a-1`) and `toastXml` containing `"Open thread"`.
     - Async `'failed'` settlement: IPC resolves `"unsupported"` when `'failed'` fires before `'show'`, clearing active state.
     - Pre-`'show'` close deferral: if `browser-window-focus` or replacement arrives before `'show'`, `notification.close()` is NOT called before `'show'`, IPC settles `"suppressed"`, and `notification.close()` IS called immediately when `'show'` later fires (preventing ghost toast).
     - Replacement: second alert gets a distinct short `id` (`t3a-2`), supersedes and closes the first alert, and stale events (`click`, `action`, `handleActivation`, `close`) for `t3a-1` are ignored.
     - Activation via `Notification.handleActivation` (both onscreen/Action Center body and `"Open thread"` button) and deduped instance `'click'`: sends `THREAD_NOTIFICATION_ACTIVATE_CHANNEL` with `{ environmentId, threadId }`, calls `electronWindow.reveal(mainWindow, { forceWindowsForeground: true })`, closes the notification, and deduplicates if both `handleActivation` and instance `'click'` fire.
     - Focus-before-activation race: `browser-window-focus` and renderer `dismiss({ reason: "focus" })` close the banner without sending `THREAD_NOTIFICATION_ACTIVATE_CHANNEL`, yet preserve `lastFocusDismissed` so an in-flight `Notification.handleActivation` for that `id` still opens the thread; whereas explicit `dismiss({ reason: "dismiss" })` supersedes `lastFocusDismissed` so a hidden/disabled thread cannot activate.
     - `userCanceled` close (`×`) clears active without activating or re-closing; `timedOut` close retains `active` without calling `close()` inside `'close'`, so subsequent `browser-window-focus` calls `notification.close()` once to clear Action Center.
     - Focused window during `show` suppresses creation (`"suppressed"`) and clears active; `before-quit` and scope disposal close active and unregister listeners/handlers.
     - Returns `"unsupported"` on `darwin`, `linux`, or `win32` when `Notification.isSupported()` is `false`.

- [ ] **Step 2: Run the tests and verify the intended failures**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run apps/desktop/src/electron/ElectronWindow.test.ts apps/desktop/src/ipc/methods/threadNotification.test.ts
```

Expected: FAIL because `ElectronWindow.reveal` does not accept `forceWindowsForeground` and `./threadNotification.ts` does not exist yet.

- [ ] **Step 3: Add the minimal production implementation**

1. Update `apps/desktop/src/electron/ElectronWindow.ts` to add `options?: { readonly forceWindowsForeground?: boolean }` to `reveal` and invoke `ensureWindowsForegroundFocus()` when UIA fallback runs under `forceWindowsForeground`.
2. Create `apps/desktop/src/ipc/methods/threadNotification.ts` implementing `buildWindowsThreadToastXml`, `parseWindowsThreadNotificationTag`, and `installThreadNotification()` per the Stage-2-validated design decisions above.
3. Wire `yield* installThreadNotification();` right after `yield* installNotificationBadge();` in `apps/desktop/src/ipc/DesktopIpcHandlers.ts`.

- [ ] **Step 4: Run the focused tests**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run apps/desktop/src/electron/ElectronWindow.test.ts apps/desktop/src/ipc/methods/threadNotification.test.ts
```

Expected: PASS.

- [ ] **Step 5: Refactor while green**

Check `apps/desktop/src/ipc/methods/threadNotification.ts` and `apps/desktop/src/electron/ElectronWindow.ts` for clean state transitions, structured `Effect.logWarning` messages, `t3code/no-low-value-comments` compliance, and zero unused exports for `knip`. Re-run focused tests if refactored.

- [ ] **Step 6: Run impacted-test verification**

Impacted surfaces: desktop window and IPC tests (`ElectronWindow.test.ts`, `threadNotification.test.ts`, `notificationBadge.test.ts`, `DesktopIpc.test.ts`, `window.test.ts`, `DesktopApp.test.ts`) and `@t3tools/desktop` typecheck.

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run apps/desktop/src/electron/ElectronWindow.test.ts apps/desktop/src/ipc/methods/threadNotification.test.ts apps/desktop/src/ipc/methods/notificationBadge.test.ts apps/desktop/src/ipc/DesktopIpc.test.ts apps/desktop/src/ipc/methods/window.test.ts apps/desktop/src/app/DesktopApp.test.ts && vp run --filter @t3tools/desktop typecheck
```

Expected: PASS.

- [ ] **Step 7: Commit the task**

```bash
git add apps/desktop/src/electron/ElectronWindow.ts apps/desktop/src/electron/ElectronWindow.test.ts apps/desktop/src/ipc/methods/threadNotification.ts apps/desktop/src/ipc/methods/threadNotification.test.ts apps/desktop/src/ipc/DesktopIpcHandlers.ts
git commit -m "feat(desktop): manage single Windows background thread notification"
```

---

### Task 3: Web notification coordinator integration (Windows Electron + standalone browser fallback)

**Files:**

- Modify: `apps/web/src/threadNotifications.ts:24-40`
- Modify: `apps/web/src/components/ThreadNotificationCoordinator.logic.ts:1-133`
- Modify: `apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts`
- Modify: `apps/web/src/components/ThreadNotificationCoordinator.tsx:20-135, 200-235, 375-425`
- Modify: `apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts`

**Interfaces:**

- Consumes: `DesktopBridge` optional methods (`showThreadNotification`, `dismissThreadNotification`, `onThreadNotificationActivate`), `DesktopThreadNotification`, `DesktopThreadNotificationActivation`, `DesktopThreadNotificationDismiss` from `@t3tools/contracts`; `isWindowsPlatform` from `apps/web/src/lib/utils.ts`; `m(msg("Open thread"))` from `apps/web/src/i18n/messages`.
- Produces:
  - `WINDOWS_THREAD_NOTIFICATION_TAG = "t3-thread-alert"` and `isWindowsNotificationClient(platform?: string): boolean` in `apps/web/src/threadNotifications.ts`
  - `buildDesktopThreadNotification(...)` and `createWindowsThreadNotificationTracker()` in `apps/web/src/components/ThreadNotificationCoordinator.logic.ts`
  - Updated `startThreadNotifications` in `apps/web/src/components/ThreadNotificationCoordinator.tsx` handling Windows single-notification replacement, `"Open thread"` desktop activation, focus/visibility clear (`reason: "focus"`) vs explicit hide/remove/disable clear (`reason: "dismiss"`), standalone Windows browser replacement with `renotify: true` and no `previous.close()`, `×` close without navigating, and accurate taskbar badge counts while keeping foreground in-app toasts and non-Windows behavior unchanged.

**Corrected Design Decisions (from Stage 2 Load-Bearing Validation `LB-4`, `LB-5`, `LB-6`, `LB-7`):**

1. **`buildDesktopThreadNotification` slice-before-trim & XML-safe bounds (`LB-5`, Stage 2 local fix):** Trim leading/trailing whitespace, slice to max lengths (`200` for `title`, `350` for `body`, `64` for `actionLabel`), and trim again (`.trim().slice(0, max).trim()` for `title` and `actionLabel`, `.slice(0, 350)` for `body`) so a space at the slice boundary never produces trailing whitespace rejected by `TrimmedNonEmptyString`, and worst-case XML stays well under Windows's 5 KB limit.
2. **Focus vs explicit dismiss reason on Electron bridge (`LB-4`, Stage 2 confirmed defect):**
   - `clearPending(reason: "focus" | "dismiss" = "dismiss")`:
     - `window` `"focus"`, `document` `"visibilitychange"` (when `visible && hasFocus()`), and `window.desktopBridge?.onNotificationBadgeClear` call `clearPending("focus")`, which passes `{ reason: "focus" }` to `dismissThreadNotification` so main preserves `lastFocusDismissed` for an in-flight toast activation.
     - `onThreadNotificationActivate`, `applyMode` (mode disable / teardown), `closeHiddenPending`, and `pruneRemovedEnvironments` pass `{ reason: "dismiss" }` so main supersedes and clears both `active` and `lastFocusDismissed`.
3. **Async Electron `showThreadNotification` outcome handling (`LB-5`, `LB-6`):**
   - Keep the existing `typeof Notification === "undefined" || Notification.permission !== "granted"` guard ahead of the OS notification branch (confirmed safe on cold `t3code://app/` by `LB-6`).
   - Only record in `windowsTracker` and increment badge when `showThreadNotification(payload)` resolves `"shown"` (and `clearGeneration` matches and the thread is still visible/attached). If it resolves `"suppressed"`, call `clearPending("focus")`. If it resolves `"unsupported"` (e.g., async `'failed'` in main) or rejects, do not increment the taskbar badge.
4. **Standalone Windows browser replacement without `previous.close()` (`LB-7`):**
   - When `isWindowsNotificationClient()` and `!window.desktopBridge?.showThreadNotification`:
     - Do **not** call `previous.close()` before creating the replacement `new Notification(...)` (avoiding Chromium `State::kLoading` / WinRT `Remove`+`Show` and Firefox `mShowPending` races).
     - Construct `new Notification(title, { body: thread.title, tag: WINDOWS_THREAD_NOTIFICATION_TAG, silent: true, renotify: true, requireInteraction: false } as WindowsNotificationOptions)` (where `type WindowsNotificationOptions = NotificationOptions & { renotify?: boolean }`), so Chromium/Firefox replace the toast in-place, pop a fresh visible banner without `SuppressPopup(true)`, stay silent (`<audio silent="true"/>`), and omit the injected `"Close"` button.
     - Store `activeWindowsWebNotification = { notification, target }`, record in `windowsTracker`, sync badge.
     - `"click"`: call `notification.close()`, `clearPending("dismiss")`, `window.focus()`, `window.desktopBridge?.revealWindow()`, and `router.navigate(...)`.
     - `"close"`: strictly guard with `if (activeWindowsWebNotification?.notification === notification)` before clearing `activeWindowsWebNotification` and calling `windowsTracker.dismissBannerIfCurrent(target)` (never navigating, and immune to stale `"close"` from superseded instances).
   - Non-Windows (`!isWindowsNotificationClient()`): preserve existing per-thread `threadNotificationTag` Web `Notification` behavior with `requireInteraction: false` unchanged.

- [ ] **Step 1: Write the failing behavioral tests**

1. Extend `apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts` with unit tests for:
   - `buildDesktopThreadNotification`: trims & bounds `title` (200), `body` (350), `actionLabel` (64), including a space right at index 199/63 proving slice-before-trim leaves no trailing whitespace.
   - `createWindowsThreadNotificationTracker`: records single latest target while counting distinct unread alerted threads, deduplicates repeat alerts for the same thread, prunes hidden/removed threads (dismissing banner only when matching current target without resurrecting earlier alerts), and clears both banner and unread count.
2. Extend `apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts` by adding Windows `platform` + `desktopBridge` mock controls to `setup()` and adding browser integration tests for:
   - **Windows Electron desktop path:** completion and input alerts call `desktopBridge.showThreadNotification` with localized `"Open thread"` `actionLabel` (zero renderer `new Notification`), badge tracks distinct unread threads across replacement, `"unsupported"` resolution does not increment badge, `"suppressed"` clears pending, `onThreadNotificationActivate` navigates to the latest thread and clears badge, `window` `"focus"` / `onNotificationBadgeClear` calls `dismissThreadNotification({ reason: "focus" })` without navigating, hiding a thread or removing its environment calls `dismissThreadNotification({ reason: "dismiss" })`, and foreground focused alerts still use in-app toasts without calling `showThreadNotification`.
   - **Windows standalone browser fallback:** completion and input alerts construct `new Notification` with `tag: "t3-thread-alert"`, `silent: true`, `renotify: true`, `requireInteraction: false`, do **not** call `first.close()` when replaced by `second`, ignore stale `"close"` on `first` after replacement, clear without navigating on `"close"` for `second`, navigate and clear badge on `"click"`, and close active notification + clear badge without navigating on `visibilitychange` when visible and focused.

- [ ] **Step 2: Run the tests and verify the intended failures**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts
```

Expected: FAIL because `buildDesktopThreadNotification`, `createWindowsThreadNotificationTracker`, `WINDOWS_THREAD_NOTIFICATION_TAG`, `isWindowsNotificationClient`, and Windows Electron/browser single-notification routing are not yet implemented.

- [ ] **Step 3: Add the minimal production implementation**

1. Update `apps/web/src/threadNotifications.ts` to export `WINDOWS_THREAD_NOTIFICATION_TAG = "t3-thread-alert"` and `isWindowsNotificationClient(platform?: string): boolean`.
2. Update `apps/web/src/components/ThreadNotificationCoordinator.logic.ts` to export `buildDesktopThreadNotification` and `createWindowsThreadNotificationTracker`.
3. Update `apps/web/src/components/ThreadNotificationCoordinator.tsx` per the Stage-2-validated design decisions above, leaving foreground in-app toasts (lines 164–204), foreground OS suppression (line 207), and non-Windows macOS/Linux per-thread Web `Notification` behavior unchanged.

- [ ] **Step 4: Run the focused tests**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts apps/web/src/threadNotifications.test.ts
```

Expected: PASS.

- [ ] **Step 5: Refactor while green**

Audit `ThreadNotificationCoordinator.tsx`, `ThreadNotificationCoordinator.logic.ts`, and `threadNotifications.ts` for clarity, comment rules (`t3code/no-low-value-comments`), zero unused exports (`knip`), and clean TypeScript types without `any`. Re-run focused tests if refactored.

- [ ] **Step 6: Run impacted-test verification**

Impacted surfaces: all notification and ElectronWindow tests across `packages/contracts`, `apps/desktop`, and `apps/web`, desktop bundle & preload bundle check, `vp run i18n:check`, and `vp run check:changed` against `f0a2aa10f5165413e863db9f1502dc4bb6fa42e8`.

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run packages/contracts/src/ipc.test.ts apps/desktop/src/electron/ElectronWindow.test.ts apps/desktop/src/ipc/methods/threadNotification.test.ts apps/desktop/src/ipc/methods/notificationBadge.test.ts apps/web/src/threadNotifications.test.ts apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts && vp run --filter @t3tools/desktop build && node apps/desktop/scripts/verify-preload-bundle.mjs && vp run i18n:check && vp run check:changed f0a2aa10f5165413e863db9f1502dc4bb6fa42e8
```

Expected: PASS.

- [ ] **Step 7: Commit the task**

```bash
git add apps/web/src/threadNotifications.ts apps/web/src/components/ThreadNotificationCoordinator.logic.ts apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts apps/web/src/components/ThreadNotificationCoordinator.tsx apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts
git commit -m "feat(web): use single Windows background thread notification"
```
