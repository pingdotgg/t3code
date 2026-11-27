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

**Goal:** When T3 Code is unfocused on Windows (both in Electron Desktop and in standalone Windows browsers), display at most one background Windows notification for the latest thread alert with an `"Open thread"` action button, replacing prior banners on each new alert, opening that thread and bringing T3 to the foreground on body or button click, clearing without changing threads on foreground focus, and dismissing without navigating when closed via `×`.

**Architecture:** On Windows Electron Desktop, add a minimal, schema-validated `DesktopBridge` IPC contract (`showThreadNotification`, `dismissThreadNotification`, `onThreadNotificationActivate`) implemented by a scoped main-process installer (`apps/desktop/src/ipc/methods/threadNotification.ts`) on `win32`. Per Stage 2 validation (`/home/dan/code/t3code/.worktrees/.the-usual-logs/windows-single-notification/load-bearing-ledger.md`), the installer sets a deterministic `app.setToastActivatorCLSID(...)` per AUMID, warms `Electron.Notification.isSupported()` at install, assigns each alert a short unique `id` (`t3a-<token>`, <= 16 chars) while closing the previous instance (calling Electron `close()` to hide the onscreen banner immediately and, when the toast has not already timed out into Action Center where Electron's `close()` calls `RemoveGroupedTagWithId`, invoking WinRT `ToastNotificationManager::History.Remove(tag, "Notifications", appUserModelId)` via Windows PowerShell so replacing or foregrounding a still-visible toast also clears Action Center without racing against newer unique IDs), renders XML-escaped `toastXml` (`<toast launch="type=action&amp;action=0&amp;tag={id}">`, `<audio silent="true"/>`, single `<action activationType="foreground" arguments="type=action&amp;action=0&amp;tag={id}" content="{actionLabel}"/>`, no `scenario="reminder"` or Close button), settles `showThreadNotification` asynchronously as `"shown" | "replaced" | "suppressed" | "unsupported"` (deferring `close()` until `'show'` if closed early), routes activations through `Notification.handleActivation` (with deduped instance `'click'` fallback and `lastFocusDismissed` preservation across focus clears), and reveals the main window via `ElectronWindow.reveal(window, { forceWindowsForeground: true })`. On standalone Windows browsers (`!window.desktopBridge`), register a minimal notification-only Service Worker (`apps/web/public/thread-notification-sw.js`, no `fetch` handler) when desktop notifications are enabled in a secure context and show the single `"t3-thread-alert"` notification via `ServiceWorkerRegistration.showNotification` with `actions: [{ action: "open-thread", title: m(msg("Open thread")) }]`, `silent: true`, `renotify: true`, `requireInteraction: false`, clearing via `registration.getNotifications({ tag: "t3-thread-alert" })` on focus/visibility/dismiss and activating via `notificationclick` -> `client.focus()` + `postMessage` (with graceful fallback to single-tag `new Notification` only when a browser or origin lacks Service Worker `actions` support). Foreground in-app toasts and macOS/Linux background notification behavior remain unchanged.

**Tech Stack:** TypeScript, Effect 4 (`effect/Effect`, `effect/Schema`, `effect/Option`), Electron `44.10.1` (`Notification`, `Notification.handleActivation`, `app.setToastActivatorCLSID`, `BrowserWindow`, `ipcMain`, `ipcRenderer`, `contextBridge`), Browser Service Worker Notifications API (`ServiceWorkerRegistration.showNotification`, `notificationclick`), React / TanStack Router (`apps/web`), Vitest via Vite+ (`vp test run`), `effect-tsgo`, `oxlint`, `oxfmt`, `knip`.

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
- **Notification-only Service Worker constraint (`apps/web/public/thread-notification-sw.js`):** Register the Service Worker **only** on standalone Windows browsers (`isWindowsNotificationClient() && !window.desktopBridge && "serviceWorker" in navigator && window.isSecureContext`) when `hasDesktopNotifications(mode)` is enabled. It must register **no `fetch` handler** (zero caching or network interception), handle `install` (`skipWaiting`) / `activate` (`clients.claim`) / `notificationclick` (`notification.close()` + focus matching client + `postMessage` activation payload, or `clients.openWindow` if no window client exists), and leave `notificationclose` passive (no focus or navigation). When a browser does not support `actions` on `ServiceWorkerRegistration.showNotification` (such as Firefox) or the origin is not a secure context, gracefully degrade to single-tag replacement (`tag: "t3-thread-alert"`, `silent: true`, `renotify: true`, `requireInteraction: false`) without `previous.close()`.
- **Live Windows verification residual:** Because this environment runs Linux, live Windows 11 shell rendering, Action Center timing, WinRT `ToastNotificationManager::History.Remove` execution, and foreground-lock behavior are unexecuted on this host (recorded in Stage 2 validator `BLOCKED ACTION` notes) and rely on exact Electron `v44.10.1`, Chromium, and Firefox C++ source proofs.

## File Responsibilities

- `packages/contracts/src/ipc.ts`: Define `DesktopThreadNotificationSchema` (`title <= 200`, `body <= 350`, `actionLabel <= 64`), `DesktopThreadNotification`, `DesktopThreadNotificationDismissSchema` (`{ reason?: "focus" | "dismiss" }`), `DesktopThreadNotificationDismiss`, `DesktopThreadNotificationResultSchema` (`"shown" | "replaced" | "suppressed" | "unsupported"`), `DesktopThreadNotificationResult`, `DesktopThreadNotificationActivation`, and optional `DesktopBridge` methods `showThreadNotification`, `dismissThreadNotification`, and `onThreadNotificationActivate`.
- `packages/contracts/src/ipc.test.ts`: Unit-test `DesktopThreadNotificationSchema`, `DesktopThreadNotificationDismissSchema`, and `DesktopThreadNotificationResultSchema` validation boundaries (valid payloads, empty body allowed, max-length rejection, blank title/actionLabel rejection, dismiss reason literals, result literals including `"replaced"`).
- `apps/desktop/src/ipc/channels.ts`: Define `SHOW_THREAD_NOTIFICATION_CHANNEL`, `DISMISS_THREAD_NOTIFICATION_CHANNEL`, and `THREAD_NOTIFICATION_ACTIVATE_CHANNEL`.
- `apps/desktop/src/preload.ts`: Expose `showThreadNotification`, `dismissThreadNotification`, and `onThreadNotificationActivate` (with runtime payload guard on activation events) on `desktopBridge`.
- `apps/desktop/src/electron/ElectronWindow.ts`: Extend `ElectronWindow.reveal` with optional `options?: { readonly forceWindowsForeground?: boolean }` so Windows toast activation invokes T3 Code's `activateWindowsForeground` + lazy `ensureWindowsForegroundFocus().focus(...)` UIA fallback without requiring a prior `prepareReveal()` call.
- `apps/desktop/src/electron/ElectronWindow.test.ts`: Extend unit tests to verify `reveal(window, { forceWindowsForeground: true })` runs Windows foreground activation and UIA fallback without a prior `prepareReveal()` while preserving existing default `reveal(window)` behavior.
- `apps/desktop/src/ipc/methods/threadNotification.ts`: Export pure XML/argument helpers (`buildWindowsThreadToastXml`, `parseWindowsThreadNotificationTag`) and scoped Electron main-process installer `installThreadNotification()` implementing deterministic `setToastActivatorCLSID` per AUMID, eager `isSupported()` warmup, single active notification replacement with unique short `id` (`t3a-<token>`), async `'show'`/`'failed'`/pre-show-replacement (`"replaced"`)/pre-show-focus (`"suppressed"`) IPC settlement, deferred `close()` when closed before `'show'`, Action Center history removal via WinRT `ToastNotificationManager::History.Remove(tag, "Notifications", appUserModelId)` (spawned via `ChildProcessSpawner` + Windows PowerShell 5.1) whenever closing a live non-timed-out toast, `Notification.handleActivation` + deduped instance `'click'` activation with `lastFocusDismissed` preservation across focus clears, `ElectronWindow.reveal(..., { forceWindowsForeground: true })`, `userCanceled` vs `timedOut` close semantics, and `browser-window-focus` / `before-quit` / finalizer cleanup.
- `apps/desktop/src/ipc/DesktopIpcHandlers.ts`: Register `yield* installThreadNotification()` alongside `installNotificationBadge()`.
- `apps/desktop/src/ipc/methods/threadNotification.test.ts`: Unit-test XML escaping/sanitization/size safety and every main-process lifecycle behavior (schema rejection, CLSID + warmup, async `'show'`/`'failed'` settlement, pre-`'show'` replacement resolving `"replaced"` vs pre-`'show'` focus resolving `"suppressed"`, pre-`'show'` close deferral executing native `close()` + Action Center removal when `'show'` arrives, unique-`id` replacement invoking Action Center removal for the replaced live toast and ignoring stale events, `Notification.handleActivation` + instance `'click'` activation & deduplication, focus-before-activation race preserving `lastFocusDismissed` vs explicit dismiss superseding it, `forceWindowsForeground: true` reveal, `userCanceled` skipping close/Action Center removal vs `timedOut` retaining active ref so later focus calls Electron `close()` without spawning PowerShell, non-win32 / unsupported / focused suppression, quit & scope disposal cleanup).
- `apps/web/public/thread-notification-sw.js`: Minimal notification-only Service Worker (zero `fetch` handler) handling `install` (`skipWaiting`), `activate` (`clients.claim`), and `notificationclick` (`event.notification.close()`, focus matching same-origin window client, `postMessage` `{ type: "t3:thread-notification-activate", environmentId, threadId }`, or `clients.openWindow` fallback when no window client is open).
- `apps/web/src/threadNotificationSw.test.ts`: Unit-test `apps/web/public/thread-notification-sw.js` handlers in isolation (confirms zero `fetch` listener registered, `notificationclick` closes notification, focuses window, posts activation target for both body and `"open-thread"` action clicks, falls back to `openWindow` when no window exists, and `notificationclose` performs no focus/navigation).
- `apps/web/src/threadNotifications.ts`: Export `WINDOWS_THREAD_NOTIFICATION_TAG = "t3-thread-alert"`, `WINDOWS_THREAD_NOTIFICATION_SW_PATH = "/thread-notification-sw.js"`, `WINDOWS_THREAD_NOTIFICATION_ACTIVATE_MESSAGE = "t3:thread-notification-activate"`, and `isWindowsNotificationClient(platform?: string): boolean` reading `window.desktopBridge?.getClientPlatform() ?? navigator.platform`.
- `apps/web/src/components/ThreadNotificationCoordinator.logic.ts`: Add pure helpers `buildDesktopThreadNotification` (slice-before-trim normalization to `200`/`350`/`64` chars) and `createWindowsThreadNotificationTracker` (single active notification target + distinct unread alerted thread keys for taskbar badge count + hide/remove-environment/clear transitions).
- `apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts`: Unit-test `buildDesktopThreadNotification` (including trailing-space-after-slice boundary) and `createWindowsThreadNotificationTracker`.
- `apps/web/src/components/ThreadNotificationCoordinator.tsx`: Wire Windows Electron bridge path (`showThreadNotification`, `dismissThreadNotification({ reason: "focus" | "dismiss" })`, `onThreadNotificationActivate`), Windows standalone browser Service Worker path (`ServiceWorkerRegistration.showNotification` with `actions: [{ action: "open-thread", title: m(msg("Open thread")) }]`, `tag: "t3-thread-alert"`, `silent: true`, `renotify: true`, `requireInteraction: false`, `getNotifications` dismissal, `serviceWorker` `message` activation) with graceful single-tag fallback when SW/`actions` is unavailable, generation guards so a superseded alert's `"replaced"` or `"suppressed"` result never clears its successor, `visibilitychange` foreground clear, and preserve foreground in-app toasts and non-Windows macOS/Linux behavior.
- `apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts`: Extend real-browser coordinator tests to verify Windows Electron single-notification lifecycle (including overlapping two-request replacement proving Alert B survives when Alert A resolves `"replaced"` or stale `"suppressed"`, focus vs explicit dismiss reasons, and `"unsupported"` outcomes), Windows standalone browser Service Worker lifecycle (`"Open thread"` action button, single-tag `renotify: true`, `message` activation navigating to latest thread, focus/visibility/hide `getNotifications` dismissal, fallback when SW/`actions` unavailable, identity-guarded `"close"`), foreground in-app popup preservation, and non-Windows preservation.
- `knip.jsonc`: Add `public/thread-notification-sw.js` to `apps/web` `entry` if `knip` flags it as an unused file (verify with `vp run check:changed` in Task 3).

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
  - `DesktopThreadNotificationResultSchema` & `DesktopThreadNotificationResult` (`"shown" | "replaced" | "suppressed" | "unsupported"`)
  - `DesktopThreadNotificationActivation` (`{ environmentId: EnvironmentId; threadId: ThreadId }`)
  - `SHOW_THREAD_NOTIFICATION_CHANNEL = "desktop:show-thread-notification"`
  - `DISMISS_THREAD_NOTIFICATION_CHANNEL = "desktop:dismiss-thread-notification"`
  - `THREAD_NOTIFICATION_ACTIVATE_CHANNEL = "desktop:thread-notification-activate"`
  - Optional `DesktopBridge` methods `showThreadNotification`, `dismissThreadNotification(input?: DesktopThreadNotificationDismiss)`, `onThreadNotificationActivate` implemented in `apps/desktop/src/preload.ts`.

- [x] **Step 1: Write the failing behavioral test**

Create `packages/contracts/src/ipc.test.ts` testing:

1. `DesktopThreadNotificationSchema` accepts valid payloads including empty `body`, trims `title` and `actionLabel`, and rejects blank `environmentId`/`threadId`/`title`/`actionLabel` as well as `title.length > 200`, `body.length > 350`, and `actionLabel.length > 64`.
2. `DesktopThreadNotificationDismissSchema` accepts `undefined`, `{}`, `{ reason: "focus" }`, `{ reason: "dismiss" }`, and rejects unknown `reason` values.
3. `DesktopThreadNotificationResultSchema` accepts `"shown"`, `"replaced"`, `"suppressed"`, `"unsupported"`, and rejects unknown literals.

- [x] **Step 2: Run the test and verify the intended failure**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run packages/contracts/src/ipc.test.ts
```

Expected: FAIL because `DesktopThreadNotificationSchema`, `DesktopThreadNotificationDismissSchema`, and `DesktopThreadNotificationResultSchema` are not yet exported from `packages/contracts/src/ipc.ts`.

- [x] **Step 3: Add the minimal production implementation**

1. In `packages/contracts/src/ipc.ts`:
   - Import `ThreadId` alongside `EnvironmentId`, `PortSchema`, `TrimmedNonEmptyString` from `./baseSchemas.ts`.
   - Export `DesktopThreadNotificationSchema` (max lengths `200`, `350`, `64` per `LB-5` 5 KB XML safety budget), `DesktopThreadNotification`, `DesktopThreadNotificationDismissSchema`, `DesktopThreadNotificationDismiss`, `DesktopThreadNotificationResultSchema` (`"shown" | "replaced" | "suppressed" | "unsupported"`), `DesktopThreadNotificationResult`, and `DesktopThreadNotificationActivation`.
   - Add optional `showThreadNotification?`, `dismissThreadNotification?`, and `onThreadNotificationActivate?` methods to `DesktopBridge` right after `onNotificationBadgeClear`.
2. In `apps/desktop/src/ipc/channels.ts`, export `SHOW_THREAD_NOTIFICATION_CHANNEL`, `DISMISS_THREAD_NOTIFICATION_CHANNEL`, and `THREAD_NOTIFICATION_ACTIVATE_CHANNEL`.
3. In `apps/desktop/src/preload.ts`, implement all three methods on `desktopBridge` (`satisfies DesktopBridge`) using `ipcRenderer.invoke`, `ipcRenderer.on`, and `ipcRenderer.removeListener` with runtime validation on `onThreadNotificationActivate` checking `target` is a non-null object with string `environmentId` and `threadId`.

- [x] **Step 4: Run the focused test**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run packages/contracts/src/ipc.test.ts
```

Expected: PASS.

- [x] **Step 5: Refactor while green**

Verify `packages/contracts/src/ipc.ts` exports have zero unused symbols for `knip` (all schemas/types are consumed across Tasks 1–3) and `apps/desktop/src/preload.ts` contains no disallowed imports.

- [x] **Step 6: Run impacted-test verification**

Impacted surfaces: `@t3tools/contracts` schema tests and typecheck, `@t3tools/desktop` preload bundle verification and typecheck (because `DesktopBridge`, `channels.ts`, and `preload.ts` changed).

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run packages/contracts/src/ipc.test.ts apps/desktop/scripts/verify-preload-bundle.test.mjs && vp run --filter @t3tools/contracts typecheck && vp run --filter @t3tools/desktop build && node apps/desktop/scripts/verify-preload-bundle.mjs && vp run --filter @t3tools/desktop typecheck
```

Expected: PASS.

- [x] **Step 7: Commit the task**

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

- Consumes: `DesktopThreadNotificationSchema`, `DesktopThreadNotificationDismissSchema`, `DesktopThreadNotificationResultSchema`, `DesktopThreadNotificationActivation`, `DesktopThreadNotificationResult` from `@t3tools/contracts`; `DesktopIpc.DesktopIpc`, `DesktopIpc.makeIpcMethod` from `../DesktopIpc.ts`; `DesktopEnvironment.DesktopEnvironment` from `../../app/DesktopEnvironment.ts`; `ElectronApp.ElectronApp` from `../../electron/ElectronApp.ts`; `ElectronWindow.ElectronWindow` from `../../electron/ElectronWindow.ts`; `HostProcess.Platform`, `HostProcess.Environment` from `@t3tools/shared/HostProcess`; `ChildProcess`, `ChildProcessSpawner` from `effect/process`; channels from `../channels.ts`.
  _(All of these services — including `DesktopEnvironment`, `HostProcess.Environment`, and `ChildProcessSpawner` — are already provided in `apps/desktop/src/main.ts` and mocked in `apps/desktop/src/app/DesktopApp.test.ts`, so no `main.ts` or `DesktopApp.test.ts` service-graph changes are needed.)_
- Produces:
  - `ElectronWindow.reveal(window, options?: { readonly forceWindowsForeground?: boolean })` in `apps/desktop/src/electron/ElectronWindow.ts`
  - `buildWindowsThreadToastXml({ id, title, body, actionLabel }): string`, `parseWindowsThreadNotificationTag(rawArguments: string): string | null`, and `installThreadNotification` in `apps/desktop/src/ipc/methods/threadNotification.ts`, registered in `installDesktopIpcHandlers()`.

**Corrected Design Decisions (from Stage 2 Validation `LB-1`–`LB-5` & Plan Review Rounds 1–2):**

1. **Deterministic COM Toast Activator CLSID & startup warmup (`LB-2`, `LB-5`):** On `win32` during `installThreadNotification()`, call `Electron.app.setToastActivatorCLSID?.(clsid)` with a fixed deterministic braced GUID (selecting the packaged vs dev GUID from `environment.isDevelopment`, matching `environment.appUserModelId`, per `SetAppToastActivatorCLSID`) BEFORE calling `Electron.Notification.isSupported()`, warming `NotificationPresenterWin` and `RegisterActivator()` ahead of the first alert instead of racing at `BEST_EFFORT` with random GUIDs.
2. **Custom `toastXml` + unique short per-alert `id` (`LB-1`, `LB-2`, `LB-3`):**
   - Assign each alert a short unique `id` `t3a-${token}` (<= 16 chars; e.g., `t3a-1`, `t3a-2`, ...), avoiding Electron `v44.10.1`'s `NotificationPresenter::notifications_` pointer-ordered `tag` collision and eliminating any async Action Center removal race against a newer alert's tag.
   - Generate XML-1.0-sanitized, XML-escaped `toastXml`:
     - `<toast launch="type=action&amp;action=0&amp;tag=${id}">`
     - `<visual><binding template="ToastGeneric"><text>${escapedTitle}</text>` plus `<text>${escapedBody}</text>` only when `body` is non-empty `</binding></visual>`
     - `<audio silent="true"/>`
     - `<actions><action activationType="foreground" arguments="type=action&amp;action=0&amp;tag=${id}" content="${escapedActionLabel}"/></actions>`
     - `</toast>` (no `scenario="reminder"`, no system `Close`/`Dismiss` button).
   - Escape `&`, `<`, `>`, `"`, `'` and strip invalid XML 1.0 control characters (`[\u0000-\u0008\u000B\u000C\u000E-\u001F]`).
3. **Async `show()` settlement, deferred pre-`'show'` close, and Action Center removal for live toasts (`LB-3`, `LB-5`, Plan Review Round 1 Finding 1 & Round 2 Findings 1–2):**
   - Each `ActiveThreadNotification` tracks `{ id, token, target, notification, shown: boolean, timedOut: boolean, pendingClose: boolean, closed: boolean, superseded: boolean, activated: boolean, settleShow: (result: DesktopThreadNotificationResult) => void }`.
   - `closeEntry(entry)` keeps a deferred close eligible until native `close()` actually runs:
     - First check `if (entry.closed) return;`.
     - Next check `if (!entry.shown) { entry.pendingClose = true; return; }` — crucially leaving `entry.closed === false` so `'show'` executes the native close.
     - Only once `entry.shown === true`: set `entry.closed = true`, call `closeNotificationSafely(entry.notification)`, and if `!entry.timedOut`, run `removeFromActionCenter(entry.id)`.
   - **Action Center removal for live toasts (Plan Review Round 2 Finding 2):** In Electron `44.10.1`, calling `notification.close()` while `!is_dismissed()` calls `ToastNotifier::Hide(toast)` (which hides the banner while moving the toast into Windows Action Center) and resets Electron's internal `notification_` handle so `RemoveGroupedTagWithId` can never be called afterward. Therefore, when `!entry.timedOut`, `closeEntry` follows `notification.close()` with a non-blocking, timeout-bounded (`5s`) `ChildProcessSpawner` call to Windows PowerShell 5.1 (`${env.SystemRoot ?? env.WINDIR}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`, `-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -Command`, matching `DesktopCliCommand.ts`) running `[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null; [Windows.UI.Notifications.ToastNotificationManager]::History.Remove($env:T3_TOAST_TAG, $env:T3_TOAST_GROUP, $env:T3_TOAST_AUMID)` with `T3_TOAST_TAG = entry.id`, `T3_TOAST_GROUP = "Notifications"`, and `T3_TOAST_AUMID = environment.appUserModelId`, logging any failure via `Effect.logWarning` without throwing. Because every alert has a unique `id` (`t3a-<token>`), removing `t3a-1` asynchronously can never delete its replacement `t3a-2`. When `entry.timedOut === true`, Electron's own `notification.close()` already invokes native C++ `RemoveGroupedTagWithId(entry.id, "Notifications", aumid)`, so PowerShell is not spawned.
   - `SHOW_THREAD_NOTIFICATION_CHANNEL` returns an `Effect.callback<DesktopThreadNotificationResult>` that settles on the first of:
     - `'show'`: sets `entry.shown = true`; if `entry.pendingClose`, calls `closeEntry(entry)` (which now sees `entry.shown === true` and `entry.closed === false`, running native `close()` + `removeFromActionCenter(entry.id)`) and settles `"suppressed"` (if not already settled as `"replaced"` or `"suppressed"`); otherwise settles `"shown"`.
     - `'failed'`: logs structured warning via `Effect.logWarning`, clears `active`/`lastFocusDismissed` if matching, and settles `"unsupported"` (if `'failed'` arrives after `'show'`, still logs warning and clears `active`).
     - Pre-`'show'` replacement by a newer `showThreadNotification`: calls `closeEntry(previous)` (sets `pendingClose = true`, leaving `closed = false`), marks `superseded = true`, and settles the superseded alert's pending IPC callback with **`"replaced"`** (distinct from `"suppressed"` so the renderer never clears its successor).
     - Pre-`'show'` focus/dismiss/quit/disposal: calls `closeEntry(previous)` (sets `pendingClose = true`, leaving `closed = false`) and settles the pending IPC callback as **`"suppressed"`**.
4. **Activation via `Notification.handleActivation` + deduped instance `'click'` & focus-vs-click race (`LB-1`, `LB-2`, `LB-4b`):**
   - On `win32`, register `Electron.Notification.handleActivation?.((details) => ...)` during `installThreadNotification()` (and replace with a no-op handler on finalizer disposal so disposed scopes never retain stale callbacks).
   - `parseWindowsThreadNotificationTag(details.arguments)` extracts the `tag` query param (e.g. `t3a-1`). On activation, look up the entry matching `id === tag` across `active` and `lastFocusDismissed`.
   - Also attach `notification.on("click", () => activateEntry(entry))` and `notification.on("action", () => activateEntry(entry))` as deduped fallbacks.
   - `activateEntry(entry)`: ignores if `entry.superseded || entry.activated`; marks `entry.activated = true`; clears `active` and `lastFocusDismissed` if matching; calls `closeEntry(entry)`; sends `THREAD_NOTIFICATION_ACTIVATE_CHANNEL` with `entry.target` to `electronWindow.main` BEFORE calling `electronWindow.reveal(window.value, { forceWindowsForeground: true })` (fixing `LB-4a`).
5. **Focus clear vs explicit supersede (`LB-3`, `LB-4b`, Stage 2 confirmed renderer race fix):**
   - `dismissCurrent(mode: "focus" | "dismiss", settlement: "replaced" | "suppressed" = "suppressed")`:
     - In `"focus"` mode (`app.on("browser-window-focus", ...)` and `DISMISS_THREAD_NOTIFICATION_CHANNEL` with `reason: "focus"`): if `active` exists, moves `active` into `lastFocusDismissed` (do NOT mark `superseded = true`), clears `active = null`, settles any pending pre-`'show'` IPC callback as `"suppressed"`, and calls `closeEntry(previous)` (hiding the visible banner + removing it from Action Center if live, or removing via Electron if `timedOut`, or deferring until `'show'` if pre-`'show'`). Does NOT emit `THREAD_NOTIFICATION_ACTIVATE_CHANNEL`. Because `Notification.handleActivation` fires independently of `delegate_`, an in-flight toast activation arriving right after `browser-window-focus` still finds `lastFocusDismissed` by `id` and opens the thread.
     - In `"dismiss"` mode (replacement in `show` with `settlement = "replaced"`, `DISMISS_THREAD_NOTIFICATION_CHANNEL` with `reason: "dismiss"` or omitted, focused-window suppression during `show`, `before-quit`, scope finalizer): marks both `active` and `lastFocusDismissed` as `superseded = true`, clears both, settles any pending pre-`'show'` IPC callback with `settlement`, and calls `closeEntry(previous)`.
   - `'close'` handler: on `details?.reason === "timedOut"`, mark `entry.timedOut = true` and keep `active` alive so a later focus/dismiss/replacement invokes Electron's native `RemoveGroupedTagWithId` via `notification.close()` without spawning PowerShell; on `userCanceled` / `applicationHidden` (or other non-`timedOut` close), mark `entry.closed = true` and clear `active` if `active?.token === token` without calling `close()` synchronously inside `'close'`, without spawning PowerShell, and without activating.
6. **Windows foreground reveal (`LB-4a`):**
   - In `apps/desktop/src/electron/ElectronWindow.ts`, extend `reveal` signature to `(window: Electron.BrowserWindow, options?: { readonly forceWindowsForeground?: boolean }) => Effect.Effect<void>`.
   - Compute `const forceWindowsForeground = platform === "win32" && (captureRevealWindows.delete(window.id) || options?.forceWindowsForeground === true);`.
   - When `forceWindowsForeground` is true and UIA fallback runs (`shellHostedForeground` or `activateWindowsForeground` failed and window is still not foreground), call `ensureWindowsForegroundFocus().focus(windowsForegroundFocusTarget(window)).catch(() => false)` so UIA fallback works even without a prior `prepareReveal()`.

- [x] **Step 1: Write the failing behavioral tests**

1. Extend `apps/desktop/src/electron/ElectronWindow.test.ts` with a test proving `reveal(window, { forceWindowsForeground: true })` on `win32` calls `app.focus()`, `window.show()`, `window.moveTop()`, `activateWindowsForeground(...)`, and falls back to `startWindowsForegroundFocusThread().focus(...)` on `ApplicationFrameWindow` / activation failure **without** calling `prepareReveal()` first, while default `reveal(window)` without `prepareReveal()` does not call `activateWindowsForeground`.
2. Create `apps/desktop/src/ipc/methods/threadNotification.test.ts` covering:
   - `buildWindowsThreadToastXml` escapes XML special characters (`& < > " '`), strips invalid XML 1.0 control chars, omits empty `<text>` when `body === ""`, sets `<toast launch="type=action&amp;action=0&amp;tag=...">`, `<audio silent="true"/>`, single `<action activationType="foreground" ... content="Open thread"/>`, contains no `scenario="reminder"` or Close/Dismiss button, and stays well under 5,120 bytes even at max schema field lengths (`200`/`350`/`64` chars of `&`).
   - `parseWindowsThreadNotificationTag` extracts `tag` from `type=action&action=0&tag=t3a-1` and returns `null` for empty/unrelated strings.
   - `installThreadNotification()` on `win32` (with mocked `ChildProcessSpawner` capturing WinRT Action Center removal commands):
     - Calls `app.setToastActivatorCLSID` with a valid braced GUID before `Notification.isSupported()` warmup.
     - Rejects invalid IPC payloads via Effect `Schema`.
     - Async `'show'` settlement: IPC resolves `"shown"` only once `'show'` fires; constructs `Electron.Notification` with short unique `id` (`t3a-1`) and `toastXml` containing `"Open thread"`.
     - Async `'failed'` settlement: IPC resolves `"unsupported"` when `'failed'` fires before `'show'`, clearing active state without spawning Action Center removal.
     - Pre-`'show'` replacement vs pre-`'show'` focus deferral: if a second alert replaces the first before `'show'`, the first IPC settles `"replaced"`, `first.close()` is NOT called before `'show'`, and once `first` later emits `'show'`, `first.close()` IS actually called AND `ChildProcessSpawner` invokes Windows PowerShell `ToastNotificationManager::History.Remove` with `T3_TOAST_TAG=t3a-1`, `T3_TOAST_GROUP=Notifications`, `T3_TOAST_AUMID=com.t3tools.t3code` while the second alert remains active; if `browser-window-focus` arrives before `'show'`, IPC settles `"suppressed"` and `close()` + Action Center removal execute once `'show'` fires.
     - Replacement of a still-visible toast: second alert gets a distinct short `id` (`t3a-2`), calls `first.close()` AND spawns Action Center removal targeting ONLY `t3a-1` (never `t3a-2`), and stale events (`click`, `action`, `handleActivation`, `close`) for `t3a-1` are ignored.
     - Foreground focus while a toast is still visible: `browser-window-focus` calls `notification.close()` AND spawns Action Center removal for its `id`, without sending `THREAD_NOTIFICATION_ACTIVATE_CHANNEL`.
     - Activation via `Notification.handleActivation` (both onscreen/Action Center body and `"Open thread"` button) and deduped instance `'click'`: sends `THREAD_NOTIFICATION_ACTIVATE_CHANNEL` with `{ environmentId, threadId }`, calls `electronWindow.reveal(mainWindow, { forceWindowsForeground: true })`, closes the notification, and deduplicates if both `handleActivation` and instance `'click'` fire.
     - Focus-before-activation race: `browser-window-focus` and renderer `dismiss({ reason: "focus" })` close the banner without sending `THREAD_NOTIFICATION_ACTIVATE_CHANNEL`, yet preserve `lastFocusDismissed` so an in-flight `Notification.handleActivation` for that `id` still opens the thread; whereas explicit `dismiss({ reason: "dismiss" })` supersedes `lastFocusDismissed` so a hidden/disabled thread cannot activate.
     - `userCanceled` close (`×`) clears active without activating, without calling `close()`, and without spawning Action Center removal; `timedOut` close retains `active` without calling `close()` inside `'close'`, and subsequent `browser-window-focus` calls `notification.close()` once (relying on Electron's native `RemoveGroupedTagWithId`) without spawning PowerShell.
     - Focused window during `show` suppresses creation (`"suppressed"`) and clears active; `before-quit` and scope disposal close active and unregister listeners/handlers.
     - Returns `"unsupported"` on `darwin`, `linux`, or `win32` when `Notification.isSupported()` is `false`.

- [x] **Step 2: Run the tests and verify the intended failures**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run apps/desktop/src/electron/ElectronWindow.test.ts apps/desktop/src/ipc/methods/threadNotification.test.ts
```

Expected: FAIL because `ElectronWindow.reveal` does not accept `forceWindowsForeground` and `./threadNotification.ts` does not exist yet.

- [x] **Step 3: Add the minimal production implementation**

1. Update `apps/desktop/src/electron/ElectronWindow.ts` to add `options?: { readonly forceWindowsForeground?: boolean }` to `reveal` and invoke `ensureWindowsForegroundFocus()` when UIA fallback runs under `forceWindowsForeground`.
2. Create `apps/desktop/src/ipc/methods/threadNotification.ts` implementing `buildWindowsThreadToastXml`, `parseWindowsThreadNotificationTag`, and `installThreadNotification()` per the Stage-2-validated and Round-1/Round-2-revised design decisions above.
3. Wire `yield* installThreadNotification();` right after `yield* installNotificationBadge();` in `apps/desktop/src/ipc/DesktopIpcHandlers.ts`.

- [x] **Step 4: Run the focused tests**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run apps/desktop/src/electron/ElectronWindow.test.ts apps/desktop/src/ipc/methods/threadNotification.test.ts
```

Expected: PASS.

- [x] **Step 5: Refactor while green**

Check `apps/desktop/src/ipc/methods/threadNotification.ts` and `apps/desktop/src/electron/ElectronWindow.ts` for clean state transitions, structured `Effect.logWarning` messages, `t3code/no-low-value-comments` compliance, and zero unused exports for `knip`. Re-run focused tests if refactored.

- [x] **Step 6: Run impacted-test verification**

Impacted surfaces: desktop window and IPC tests (`ElectronWindow.test.ts`, `threadNotification.test.ts`, `notificationBadge.test.ts`, `DesktopIpc.test.ts`, `window.test.ts`, `DesktopApp.test.ts`) and `@t3tools/desktop` typecheck.

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run apps/desktop/src/electron/ElectronWindow.test.ts apps/desktop/src/ipc/methods/threadNotification.test.ts apps/desktop/src/ipc/methods/notificationBadge.test.ts apps/desktop/src/ipc/DesktopIpc.test.ts apps/desktop/src/ipc/methods/window.test.ts apps/desktop/src/app/DesktopApp.test.ts && vp run --filter @t3tools/desktop typecheck
```

Expected: PASS.

- [x] **Step 7: Commit the task**

```bash
git add apps/desktop/src/electron/ElectronWindow.ts apps/desktop/src/electron/ElectronWindow.test.ts apps/desktop/src/ipc/methods/threadNotification.ts apps/desktop/src/ipc/methods/threadNotification.test.ts apps/desktop/src/ipc/DesktopIpcHandlers.ts
git commit -m "feat(desktop): manage single Windows background thread notification"
```

---

### Task 3: Web notification coordinator integration (Windows Electron + Windows browser Service Worker with `"Open thread"` button)

**Files:**

- Create: `apps/web/public/thread-notification-sw.js`
- Create: `apps/web/src/threadNotificationSw.test.ts`
- Modify: `apps/web/src/threadNotifications.ts:24-40`
- Modify: `apps/web/src/components/ThreadNotificationCoordinator.logic.ts:1-133`
- Modify: `apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts`
- Modify: `apps/web/src/components/ThreadNotificationCoordinator.tsx:20-135, 200-235, 375-425`
- Modify: `apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts`
- Modify (if required by `knip`): `knip.jsonc`

**Interfaces:**

- Consumes: `DesktopBridge` optional methods (`showThreadNotification`, `dismissThreadNotification`, `onThreadNotificationActivate`), `DesktopThreadNotification`, `DesktopThreadNotificationActivation`, `DesktopThreadNotificationDismiss`, `DesktopThreadNotificationResult` from `@t3tools/contracts`; `isWindowsPlatform` from `apps/web/src/lib/utils.ts`; `m(msg("Open thread"))` from `apps/web/src/i18n/messages`.
- Produces:
  - Notification-only Service Worker at `apps/web/public/thread-notification-sw.js` (served at `/thread-notification-sw.js`; zero `fetch` handler).
  - `WINDOWS_THREAD_NOTIFICATION_TAG = "t3-thread-alert"`, `WINDOWS_THREAD_NOTIFICATION_SW_PATH = "/thread-notification-sw.js"`, `WINDOWS_THREAD_NOTIFICATION_ACTIVATE_MESSAGE = "t3:thread-notification-activate"`, and `isWindowsNotificationClient(platform?: string): boolean` in `apps/web/src/threadNotifications.ts`.
  - `buildDesktopThreadNotification(...)` and `createWindowsThreadNotificationTracker()` in `apps/web/src/components/ThreadNotificationCoordinator.logic.ts`.
  - Updated `startThreadNotifications` in `apps/web/src/components/ThreadNotificationCoordinator.tsx` supporting:
    1. Windows Electron Desktop via `desktopBridge` (`"Open thread"` action button, single notification replacement, safe `"replaced"` vs `"suppressed"` handling, focus vs explicit dismiss reasons),
    2. Standalone Windows browsers via notification-only Service Worker `registration.showNotification` (`actions: [{ action: "open-thread", title: m(msg("Open thread")) }]`, `tag: "t3-thread-alert"`, `silent: true`, `renotify: true`, `requireInteraction: false`, `getNotifications` clearing on focus/visibility/hide/disable, `serviceWorker` `message` navigation on click/action, graceful fallback to single-tag `new Notification` when SW/`actions` is unsupported),
    3. Unchanged foreground in-app popups and unchanged macOS/Linux background notifications.

**Corrected Design Decisions (from Stage 2 Validation `LB-4`–`LB-7` & Plan Review Round 1):**

1. **`buildDesktopThreadNotification` slice-before-trim & XML-safe bounds (`LB-5`, Stage 2 local fix):** `.trim().slice(0, max).trim()` for `title` (200) and `actionLabel` (64), `.slice(0, 350)` for `body`, so slice-boundary whitespace never fails `TrimmedNonEmptyString` and worst-case XML stays under 5 KB.
2. **Superseded-alert protection (Plan Review Round 1 Finding 1):**
   - On `showDesktopNotification(payload)` resolution:
     - `"replaced"`: return immediately without touching `windowsTracker`, badge, or dismissing the successor.
     - `"suppressed"`: ONLY call `clearPending("focus")` when `showGeneration === windowsShowGeneration` (a superseded alert's late `"suppressed"` response can never clear its replacement).
     - `"unsupported"` or rejection: return without incrementing the taskbar badge.
     - `"shown"`: if `clearGeneration !== windowsClearGeneration`, return without mutating state; if the thread is now hidden or its environment removed, dismiss only when `showGeneration === windowsShowGeneration`; otherwise record in `windowsTracker` (`updateBanner: showGeneration === windowsShowGeneration`) and sync badge.
   - Apply the same `showGeneration`/`clearGeneration` guards around the async Service Worker `showNotification` call so an earlier in-flight browser alert can never clear or overwrite a newer alert or resurrect a focus-cleared banner.
3. **Focus vs explicit dismiss reason on Electron bridge (`LB-4`, Stage 2 confirmed defect):**
   - `clearPending(reason: "focus" | "dismiss" = "dismiss")`:
     - `window` `"focus"`, `document` `"visibilitychange"` (when `visible && hasFocus()`), and `window.desktopBridge?.onNotificationBadgeClear` call `clearPending("focus")`, passing `{ reason: "focus" }` to `dismissThreadNotification` so main preserves `lastFocusDismissed` for an in-flight toast activation.
     - `onThreadNotificationActivate`, Service Worker activation message, `applyMode` (mode disable / teardown), `closeHiddenPending`, and `pruneRemovedEnvironments` pass `{ reason: "dismiss" }` so main supersedes both `active` and `lastFocusDismissed`.
4. **Standalone Windows browser `"Open thread"` button via notification-only Service Worker (Plan Review Round 1 Finding 2 + `LB-7`):**
   - Create `apps/web/public/thread-notification-sw.js` with:
     - NO `fetch` event listener (zero network/cache interception).
     - `install`: `self.skipWaiting()`.
     - `activate`: `event.waitUntil(self.clients.claim())`.
     - `notificationclick`: calls `event.notification.close()`, reads `event.notification.data` (`{ environmentId, threadId, url }`), finds matching same-origin window client via `self.clients.matchAll({ type: "window", includeUncontrolled: true })`, calls `client.focus()` and `client.postMessage({ type: "t3:thread-notification-activate", environmentId, threadId })`, or falls back to `self.clients.openWindow(url)` when no window client is open and `url` starts with `"/"`.
     - `notificationclose`: no-op (never focuses or opens a window when user clicks `×`).
   - In `ThreadNotificationCoordinator.tsx`:
     - When `isWindowsNotificationClient() && !window.desktopBridge?.showThreadNotification && hasDesktopNotifications(nextMode)`:
       - If `"serviceWorker" in navigator && window.isSecureContext`, eagerly initiate `navigator.serviceWorker.register(WINDOWS_THREAD_NOTIFICATION_SW_PATH, { scope: "/" })` and attach a `navigator.serviceWorker` `"message"` listener handling `WINDOWS_THREAD_NOTIFICATION_ACTIVATE_MESSAGE` by validating string `environmentId`/`threadId`, calling `clearPending("dismiss")`, and calling `router.navigate({ to: "/$environmentId/$threadId", params: { environmentId, threadId } })`. Remove the `"message"` listener in `stops`.
     - Helper `closeWindowsBrowserSwBanners()`: if an active Service Worker registration exists, calls `registration.getNotifications({ tag: WINDOWS_THREAD_NOTIFICATION_TAG }).then((items) => items.forEach((n) => n.close())).catch(() => undefined)` — called from `clearPending()` and `pruneWindowsPending()` when `result.dismissBanner` is true.
     - In `present()` for standalone Windows browser (`isWindows && !showDesktopNotification`):
       - When an active Service Worker registration (`registration.active` or resolved ready registration) is available:
         - Call `registration.showNotification(title, { body: thread.title, tag: WINDOWS_THREAD_NOTIFICATION_TAG, silent: true, renotify: true, requireInteraction: false, actions: [{ action: "open-thread", title: m(msg("Open thread")) }], data: { environmentId, threadId: thread.id, url: \`/${encodeURIComponent(environmentId)}/${encodeURIComponent(thread.id)}\` } } as WindowsServiceWorkerNotificationOptions)`.
         - Do **not** call `previous.close()` before `showNotification` (preserving `LB-7`'s atomic in-place `tag` + `renotify: true` replacement).
         - If `showNotification` throws `TypeError` (e.g., a browser such as Firefox that rejects `actions` in `showNotification`), retry `showNotification` without `actions`, or fall back to single-tag `new Notification` without `previous.close()`.
         - After `showNotification` resolves (guarded by `clearGeneration === windowsClearGeneration` and hidden/removed checks, closing via `closeWindowsBrowserSwBanners()` if cleared/hidden while in flight and `showGeneration === windowsShowGeneration`), record in `windowsTracker` and sync badge.
       - When Service Worker is unavailable (e.g., insecure HTTP LAN origin or registration failed/inactive):
         - Fall back to `new Notification(title, { body: thread.title, tag: WINDOWS_THREAD_NOTIFICATION_TAG, silent: true, renotify: true, requireInteraction: false } as WindowsNotificationOptions)` without calling `previous.close()`, attach `"click"` (close, `clearPending("dismiss")`, `window.focus()`, `router.navigate(...)`) and `"close"` (strict `activeWindowsWebNotification?.notification === notification` guard without navigating), record in `windowsTracker`, and sync badge.
   - Non-Windows (`!isWindowsNotificationClient()`): preserve existing per-thread `threadNotificationTag` Web `Notification` behavior with `requireInteraction: false` unchanged, and never register the Service Worker.

- [ ] **Step 1: Write the failing behavioral tests**

1. Create `apps/web/src/threadNotificationSw.test.ts` testing `apps/web/public/thread-notification-sw.js` in a sandboxed VM/fake worker scope:
   - Registers `install`, `activate`, `notificationclick` (and no `fetch` listener).
   - `notificationclick` (both body click `action: ""` and button click `action: "open-thread"`) calls `event.notification.close()`, focuses an existing window client, and posts `{ type: "t3:thread-notification-activate", environmentId, threadId }`.
   - `notificationclick` opens `data.url` via `clients.openWindow` when no window client is open (and rejects non-relative/external URLs).
   - `notificationclose` (if dispatched) does not focus or message any client.
2. Extend `apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts` with unit tests for:
   - `buildDesktopThreadNotification`: trims & bounds `title` (200), `body` (350), `actionLabel` (64), including a space right at index 199/63 proving slice-before-trim leaves no trailing whitespace.
   - `createWindowsThreadNotificationTracker`: records single latest target while counting distinct unread alerted threads, deduplicates repeat alerts for the same thread, prunes hidden/removed threads (dismissing banner only when matching current target without resurrecting earlier alerts), and clears both banner and unread count.
3. Extend `apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts` by adding Windows `platform`, `desktopBridge`, and `navigator.serviceWorker` mock controls to `setup()` and adding browser integration tests for:
   - **Windows Electron desktop path:** completion and input alerts call `desktopBridge.showThreadNotification` with localized `"Open thread"` `actionLabel` (zero renderer `new Notification`), badge tracks distinct unread threads across replacement, `"unsupported"` resolution does not increment badge, `onThreadNotificationActivate` navigates to the latest thread and clears badge, `window` `"focus"` / `onNotificationBadgeClear` calls `dismissThreadNotification({ reason: "focus" })` without navigating, hiding a thread or removing its environment calls `dismissThreadNotification({ reason: "dismiss" })`, and foreground focused alerts still use in-app toasts without calling `showThreadNotification`.
   - **Overlapping two-request replacement test (Plan Review Finding 1):** Alert A starts showing (deferred promise); Alert B replaces A before A resolves; Alert A resolves `"replaced"` (and also verified with a stale `"suppressed"` response) -> renderer MUST NOT call `dismissThreadNotification`, Alert B resolves `"shown"`, and badge stays active for Alert B.
   - **Windows standalone browser Service Worker path:** registers `/thread-notification-sw.js` on Windows browser when desktop notifications are enabled, calls `registration.showNotification` with `tag: "t3-thread-alert"`, `silent: true`, `renotify: true`, `requireInteraction: false`, and `actions: [{ action: "open-thread", title: "Open thread" }]` (and does NOT call `previous.close()`), replaces cleanly on a second alert, navigates to the latest thread and clears badge on `serviceWorker` `"message"` (`t3:thread-notification-activate`), closes `"t3-thread-alert"` notifications via `registration.getNotifications` without navigating on `window` `"focus"` and `visibilitychange` (visible + focused) and environment removal, and gracefully falls back to single-tag `new Notification` (with `renotify: true`, `requireInteraction: false`, identity-guarded `"close"`, no `previous.close()`) when `serviceWorker` is absent or `actions` throws `TypeError`.

- [ ] **Step 2: Run the tests and verify the intended failures**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run apps/web/src/threadNotificationSw.test.ts apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts
```

Expected: FAIL because `apps/web/public/thread-notification-sw.js`, `buildDesktopThreadNotification`, `createWindowsThreadNotificationTracker`, `WINDOWS_THREAD_NOTIFICATION_TAG`, `isWindowsNotificationClient`, and the updated Windows Electron/browser coordinator routing are not yet implemented.

- [ ] **Step 3: Add the minimal production implementation**

1. Create `apps/web/public/thread-notification-sw.js` (minimal notification-only Service Worker, no `fetch` handler).
2. Update `apps/web/src/threadNotifications.ts` to export `WINDOWS_THREAD_NOTIFICATION_TAG`, `WINDOWS_THREAD_NOTIFICATION_SW_PATH`, `WINDOWS_THREAD_NOTIFICATION_ACTIVATE_MESSAGE`, and `isWindowsNotificationClient(platform?: string): boolean`.
3. Update `apps/web/src/components/ThreadNotificationCoordinator.logic.ts` to export `buildDesktopThreadNotification` and `createWindowsThreadNotificationTracker`.
4. Update `apps/web/src/components/ThreadNotificationCoordinator.tsx` per the Stage-2-validated and Round-1-revised design decisions above, leaving foreground in-app toasts (lines 164–204), foreground OS suppression (line 207), and non-Windows macOS/Linux per-thread Web `Notification` behavior unchanged.
5. Update `knip.jsonc` if `vp run knip:check` reports `apps/web/public/thread-notification-sw.js`.

- [ ] **Step 4: Run the focused tests**

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run apps/web/src/threadNotificationSw.test.ts apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts apps/web/src/threadNotifications.test.ts
```

Expected: PASS.

- [ ] **Step 5: Refactor while green**

Audit `apps/web/public/thread-notification-sw.js`, `ThreadNotificationCoordinator.tsx`, `ThreadNotificationCoordinator.logic.ts`, and `threadNotifications.ts` for clarity, comment rules (`t3code/no-low-value-comments`), zero unused exports (`knip`), and clean TypeScript types without `any`. Re-run focused tests if refactored.

- [ ] **Step 6: Run impacted-test verification**

Impacted surfaces: all notification and ElectronWindow tests across `packages/contracts`, `apps/desktop`, and `apps/web`, desktop bundle & preload bundle check, `vp run i18n:check`, and `vp run check:changed` against `f0a2aa10f5165413e863db9f1502dc4bb6fa42e8`.

Run:

```bash
export PATH="/usr/local/bin:$PWD/node_modules/.bin:$PATH"
vp test run packages/contracts/src/ipc.test.ts apps/desktop/src/electron/ElectronWindow.test.ts apps/desktop/src/ipc/methods/threadNotification.test.ts apps/desktop/src/ipc/methods/notificationBadge.test.ts apps/web/src/threadNotifications.test.ts apps/web/src/threadNotificationSw.test.ts apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts && vp run --filter @t3tools/desktop build && node apps/desktop/scripts/verify-preload-bundle.mjs && vp run i18n:check && vp run check:changed f0a2aa10f5165413e863db9f1502dc4bb6fa42e8
```

Expected: PASS.

- [ ] **Step 7: Commit the task**

```bash
git add apps/web/public/thread-notification-sw.js apps/web/src/threadNotificationSw.test.ts apps/web/src/threadNotifications.ts apps/web/src/components/ThreadNotificationCoordinator.logic.ts apps/web/src/components/ThreadNotificationCoordinator.logic.test.ts apps/web/src/components/ThreadNotificationCoordinator.tsx apps/web/src/components/ThreadNotificationCoordinator.badge.browser.test.ts
git commit -m "feat(web): use single Windows background thread notification"
```
