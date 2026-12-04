# iOS Multiple Windows (iPad & iPhone Duo)

> **Status:** In progress on branch `mtalk/ios-multi-window`. #35363 squashed in as the base; "Open in New Window", bring-forward, per-window restore, and two §6.1 fixes are built and working on the iPhone Duo simulator (Release). See [§8 Build record](#8-build-record).

## 1. Problem & Goal

mTalk on iOS has exactly one window. On an iPad (Windowed Apps / Stage Manager) or an unfolded iPhone Duo you can't keep two threads side by side — e.g. watch one agent run while steering another — without bouncing through the sidebar.

**Goal (v1):** On iPad and the iPhone Duo's inner display, a user can open a specific thread in its own window, keep several windows on different threads, and get each window back where it was after a relaunch or `update:ios`. Single-window behaviour (all iPhones, Duo folded, Android) is unchanged.

Non-goals: Android multi-window, side-by-side on non-Duo iPhones (Apple doesn't offer it), a JS runtime per window.

## 2. Upstream Prior Art

Searched `pingdotgg/t3code` PRs and issues for "multiple windows", "multi-window", "new window", "scene", "UIScene", "Stage Manager", "iPhone Duo", "NSUserActivity" (2026-12-03).

| Item                                                                                                           | Status                  | Relevance                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------------------------------------------------------------------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [#35363](https://github.com/pingdotgg/t3code/pull/35363) feat(mobile): multiple windows on iPad and iPhone Duo | Open, head `8c7d2e77e0` | **The base we adopt.** Turns on multiple scenes; each window is its own React root on one JS runtime; tracks the last-used window; per-window navigation containers; drafts pruned against every window's routes; splash and app-delegate-window leaks fixed. Tested by a contributor on iPad and Duo simulators (Release). Maintainer (Maria) still called it "not ready"; Macroscope flagged 2 blocking issues; CodeRabbit left 13 comments. |
| [#39332](https://github.com/pingdotgg/t3code/pull/39332) multiple desktop windows from the File menu           | Open                    | Desktop only; out of scope, but the same "open a thread in a new window" idea on another surface.                                                                                                                                                                                                                                                                                                                                              |
| #41048, #45372 (Duo thread selection / draft-link freeze fixes)                                                | Open                    | Touch nearby navigation code; expect small sync conflicts.                                                                                                                                                                                                                                                                                                                                                                                     |
| [#12050](https://github.com/pingdotgg/t3code/pull/12050) read display scale from the view's scene              | Merged                  | Already removed `UIScreen.main` reads — less single-screen debt.                                                                                                                                                                                                                                                                                                                                                                               |

No upstream issue or discussion asks for "open thread in new window" or per-window restore.

### Evaluation of #35363 against mTalk

**Proof run (2026-12-03):** merged `8c7d2e77e0` into mTalk `main` in a scratch worktree — **no conflicts**, only the PR's 9 commits / 22 files come in. `apps/mobile` typecheck passes; the PR's 4 test files (15 tests) pass. Not yet run on a simulator in mTalk.

| v1 need                                    | #35363                                                                                                                                                    | What we add                                                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| Multiple windows, shared data              | ✅ Plist plugin, one React root per scene, shared atom registry + connections                                                                             | —                                                                                                                             |
| Each window navigates independently        | ✅ Per-window containers in `NavigationIndependentTree`; app-wide work (links, quick actions, notification taps) goes to the last-used window             | —                                                                                                                             |
| Open a **specific thread** in a new window | ❌ No `activateSceneSession`; a new window opens on the remembered chat (wide) or the list (compact)                                                      | Native `openWindow(url)` + a SceneDelegate override that hands the URL to that window's root (§6.2)                           |
| Windows come back where they were          | ❌ Every reconnected window but the first reads the one global remembered chat, so after a relaunch they all show the same thread                         | `stateRestorationActivity` carrying the window's route URL, fed through the same path as `openWindow` (§6.3)                  |
| System reclaiming a background window      | ❌ `didDisconnect` is treated as "closed", so that window's new-task drafts, branch checkouts and share imports get pruned                                | Treat disconnect as "detached"; prune only on `didDiscardSceneSessions`                                                       |
| Known PR bugs                              | ❌ Approval-coordinator unregisters on any window close; in-session workspace selection shared across windows; Expo dev client crashes on a second window | Ref-count approvals; window-owned selection; skip the plugin in dev-client builds (as the PR already does for capture builds) |

**Verdict: fit — adopt and extend, don't rebuild.** Our needs differ only in additions (open-in-window, restore, disconnect handling), and all of them sit on top of the PR's model rather than against it. Building our own would re-derive the same ~640 lines, including fixes that took the PR two review rounds and device testing (the splash screen on secondary windows, the app delegate keeping closed windows alive, link routing before a container attaches).

**Why the URL can't go through `Linking`:** Expo's `ExpoAppSceneDelegate` rebuilds launch options only for the first `startReactNative`, and forwards every scene's URLs/activities through one app-wide forwarder with no scene attached (`node_modules/expo/ios/Expo/ExpoAppSceneDelegate.swift`). #35363 sends `Linking` URL events to the _last-used_ window — which, at the moment a new scene connects, is still the old one. So the new window's URL has to arrive as that root's initial props, not as a link.

## 3. Platform Facts (verified 2026-12-03)

- Multiple windows need the scene life cycle **and** `UIApplicationSupportsMultipleScenes = true`; Apple: "Supporting multiple scenes is optional, and may require restructuring your app's data model." ([docs](https://developer.apple.com/documentation/uikit/transitioning-to-the-uikit-scene-based-life-cycle))
- iOS 27 SDK: apps without the scene life cycle fail to launch; multiple windows stay optional ([iOS 27 release notes](https://developer.apple.com/documentation/ios-ipados-release-notes/ios-ipados-27-release-notes), [TN3187](https://developer.apple.com/documentation/technotes/tn3187-migrating-to-the-uikit-scene-based-life-cycle)). **mTalk already complies** — Expo 58 / RN 0.88 generate `SceneDelegate.swift` and the scene manifest; only the multiple-scenes key is off.
- Open a window with `UIApplication.activateSceneSession(for:)` (iOS 17+; our target is 18.0) and an `NSUserActivity` ([docs](<https://developer.apple.com/documentation/uikit/uiapplication/activatescenesession(for:errorhandler:)>)). `requestSceneSessionActivation` is deprecated.
- Per-window restore: `stateRestorationActivity(for:)` → `session.stateRestorationActivity` on reconnect ([docs](<https://developer.apple.com/documentation/uikit/uiscenedelegate/staterestorationactivity(for:)>)). UIKit may disconnect a background scene to reclaim memory and reconnect it later ([sceneDidDisconnect](<https://developer.apple.com/documentation/uikit/uiscenedelegate/scenediddisconnect(_:)>)).
- **iPhone Duo** (iOS 27.1): new windows can't be created on the outer display, and availability changes as the device folds — handle activation errors and prefer `UIWindowSceneActivationAction`, which hides itself ([Tech Talk 111464](https://developer.apple.com/videos/play/tech-talks/111464/)). "If your app supports this on iPad, it will on iPhone Duo as well" (same talk). "Tablet mode" is not an Apple term; mTalk already lays the inner display out as `duo-unfolded` (`apps/mobile/src/lib/device-type.ts`).
- **React Native 0.88:** scene support "limited to a single scene" ([blog](https://reactnative.dev/blog/2026/10/19/react-native-0.88)), but every scene's `startReactNative` reuses one `reactHost` (`RCTRootViewFactory.mm`), which is exactly what #35363 relies on. `Dimensions`, `AppState`, `Alert`, and Expo's `currentViewController()` stay app-global / key-window.

Not verified: Stage Manager on Duo; size classes inside Duo Split View; whether the iPadOS 26 menu bar shows a system "New Window" item for us automatically.

## 4. Options Considered

| Option                                                                | Verdict                                                                                                                                                         |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **A. Wait for upstream #35363**                                       | Rejected. It may not merge (it's a feature against upstream's bug-fix-first contribution rule, and still changing) and lacks open-in-window and restore anyway. |
| **B. Adopt #35363 at `8c7d2e77e0`, fix its gaps, add v1 features** ✅ | Chosen. Merges cleanly today; right architecture; extensions are additive.                                                                                      |
| **C. Build our own**                                                  | Rejected. Same architecture, ~640 lines redone, and it can't live in `*/mtalk/` anyway (App shell and root navigation are upstream files).                      |
| **D. JS runtime per window** (RN template's factory-per-scene)        | Rejected. Doubles memory, connections and sync traffic per window.                                                                                              |

## 5. Decision

Option B, with "Open in New Window" and restore in v1 (Mark, 2026-12-03). Expect conflicts with upstream either way — the PR is still moving and our fixes touch its files — so:

- Take #35363 as **one squashed commit** pinned to `8c7d2e77e0` (`feat(mobile): multiple windows (upstream t3code#35363 @ 8c7d2e77e0)`), so a later upstream version can replace it wholesale.
- Put our additions in new files where possible (`plugins/withMtalkSceneDelegate.cjs`, `src/mtalk/windows/`).
- Optional, Mark's call: offer the ref-counting and window-owned-selection fixes back on the PR thread.

## 6. Implementation Plan (v1)

### 6.1 Base: adopt and harden #35363

- Squash-merge `8c7d2e77e0`.
- Fix: ref-count environment registrations in `ConnectDeviceApprovalCoordinator`; make in-session workspace selection window-owned (persisted selection only seeds a window with no restore activity); report `detached` (not `closed`) on scene disconnect and prune drafts only on `application(_:didDiscardSceneSessions:)`.
- Skip `withIosMultipleWindows` for dev-client builds (crash: `UIViewControllerHierarchyInconsistency`). `update:ios` builds Release, so real installs get windows.
- Re-check each Macroscope/CodeRabbit finding at `8c7d2e77e0` (focus tracking only by touches/key changes; detach marked as close; checkout `Dialog.alert` window; `settingsLinkPage` using another window's metrics) and the other per-window coordinators (`SubscriptionUsageCoordinator`, `GlobalVoiceInputControl`, `SplashScreenCoordinator`) for duplicate work.

### 6.2 Open a thread in a new window

- **Native (`t3-native-controls`):** `openWindow(url)` → `activateSceneSession(for:)` with an `NSUserActivity` of type `com.markwai.mtalk.window` and `userInfo.url = mtalk://threads/<env>/<thread>`; returns the activation error.
- **SceneDelegate (config plugin, since `ios/` is generated):** override `scene(_:willConnectTo:options:)` to read our activity (or `session.stateRestorationActivity`) before calling `super`, expose it through `initialProperties` as `{ initialUrl }`, and **don't** pass that activity to Expo's app-wide forwarder.
- **JS:** `App` reads `initialUrl` from its props; #35363's `initialWindowURL(windowId)` prefers it over the remembered chat.
- **If the thread is already open in another window, bring that window forward instead** of opening a duplicate (Apple's usual pattern; avoids two composers sharing one thread draft's caret/reset state).
- **Availability is live:** the window observer reports whether new windows can open now (Duo fold/unfold changes it); entries hide when they can't.
- **Entry points:** thread row context menu, thread header overflow menu, command palette. Check the iPadOS menu bar for a system New Window item before adding a shortcut; ⌘N is already New Task.

### 6.3 Restore windows

- JS pushes the window's current route URL to its window observer on navigation; the SceneDelegate returns it from `stateRestorationActivity(for:)`.
- On reconnect, `session.stateRestorationActivity` flows through the same `initialUrl` path as 6.2 — so restore and open-in-window share one mechanism, and #35363's JS window ids stay in-process (no persistent-id rewrite).

### 6.4 Proof (Release build, Xcode 27.x simulators)

iPad (Windowed Apps and Stage Manager) and iPhone Duo:

- open thread A, "Open in New Window" on thread B → B opens in its own window; opening A again brings A's window forward
- sheets, settings, and dialogs stay in their own window; closing one window leaves the other working
- relaunch / `update:ios` → each window restores its own thread
- background window reclaimed by the system, then reopened → its route and new-task draft survive
- Duo outer display: entries hidden; fold/unfold keeps windows
- iPhone and Android: no visible change

### Later (v1.1, only if the proof or use shows the need)

- A notification or link for a thread already open in window B brings B forward (`targetContentIdentifier` / activate B's session) instead of the last-used window.
- Native viewers (image/video/file/share) present from the asking window, one per window.
- Move `Dimensions`/`useWindowDimensions` callers (32 non-test files) onto per-window metrics **only where the proof shows a broken layout**; each move is a sync conflict.

## 7. Risks

- **Upstream divergence:** if upstream lands a different #35363, replace our squashed base with it and re-apply our additions.
- **react-native-screens fork:** its `UISplitViewController`/header invariants have only had #35363's simulator test with several scenes.
- **Memory:** each window is a full workspace React tree; measure 3–4 windows on an older iPad.

## 8. Build record

Branch `mtalk/ios-multi-window` (2026-12-03):

- `a7fabf0b44` — #35363 squashed at `8c7d2e77e0`.
- `fbbbdb50d7` — "Open in New Window" (thread row menu, command palette), bring-forward, per-window restore. Native: `MtalkAppWindows.swift`, `restorationPath` on `T3WindowStateView`, `openWindow` on `T3NativeControls`; `plugins/withMtalkSceneDelegate.cjs` writes the SceneDelegate and declares the activity type. JS: `src/mtalk/windows/appWindowRoutes.ts`, `App.tsx`. Multiple windows are off in dev-variant builds.
- `9e666b3b04` — device-approval watchers are ref-counted across windows; workspace selections are per window (the shared copy is saved and seeds a new window).

- Review fixes (fresh Opus 5.5 read, no blockers): the window that asks is the one touched last (side by side both stay active); a restored route reopens only where the window has columns, so a plain iPhone still reopens on its list; only routes that round-trip through a link are saved (drafts and path-less pages keep the last good route); device-approval doc comment and per-window selection recording tidied.

Proven on the iPhone Duo simulator (iOS 27.2, Release build, isolated server):

- A thread opens in a new window; opening a thread another window already shows brings that window forward (no new scene).
- A window iOS had disconnected is matched by its saved route, reconnects, and restores its own thread (not the shared remembered chat).
- Switching tabs returns to the window's own chat.

Not done or not proven yet:

- Header entry point: the thread header has no general overflow menu, so v1 has the row menu and command palette only.
- Cold relaunch of several windows at once; iPad (the device panel offers no iPad simulator); Duo fold/unfold hiding the entry; plain iPhone showing no change.
- Drafts still pruned when iOS disconnects a background window (§6.1 "detached"); Macroscope/CodeRabbit findings not re-checked.
- Translations: the new "Open in New Window" string falls back to English; mobile catalogs were already stale on `main`.
- Local testing: build Release for the simulator with ad-hoc signing (`CODE_SIGN_IDENTITY=-`); unsigned builds can't read the keychain and fail to load connections.
