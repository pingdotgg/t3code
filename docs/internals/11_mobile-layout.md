# Mobile layout

The mobile app runs on phones, foldables, tablets and resizable iPad windows. One rule keeps
that manageable: each layer below makes one decision, and no layer makes another's. A feature
screen never asks which platform or window width it is on.

![Wide window as five stacked layers: router, workspace shell, feature screens, design system, native](./images/mobile-workspace-split.png)

![A compact Android screen as the same five layers](./images/mobile-layers.png)

## The layers

1. **Router.** The [root stack](../../apps/mobile/src/Stack.tsx) is the layout state: what is
   selected, what is pushed, which sheet is open. Rotating, folding or resizing renders the same
   stack differently. Nothing remembers which column a page was in. Each route declares what it
   is with a [preset](../../apps/mobile/src/features/layout/route-options.ts) (`pageRoute`,
   `sheetRoute`, `modalRoute`, `immersiveRoute`); the preset owns detents, corner radius, header
   appearance and the Android fallback. See [Mobile navigation](./12_mobile-navigation.md).
2. **Workspace shell.** [`features/layout`](../../apps/mobile/src/features/layout/) owns placement
   and widths, from the width class in [`layout.ts`](../../apps/mobile/src/lib/layout.ts):
   - _Expanded_: sidebar, content and inspector columns.
   - _Medium_ (600–720pt wide): the sidebar sits beside a list and floats over a page.
   - _Compact_ (under 600pt either way): the sidebar is the root, and pages push.
   - Where the inspector column does not fit, the inspector is a sheet.

   The workspace tabs, dock and toolbars live in `features/layout/workspace`. Stacks nested in a
   sheet or popover, and screens rendered under a route of their own, also come from here.

3. **Feature screens.** A screen places content by role. It draws one `AppBar` (or `SheetHeader`
   for a form sheet), renders its page, declares its inspector panes with `<Inspector>`, and asks
   for them with `showInspector()`. The shell decides between column and sheet. Choosing a route,
   a component, header options or an inset by width or platform here is the bug this structure
   exists to prevent.
4. **Design system.** Every pane, page, sheet and modal has an `AppBar` with the same contract on
   both platforms; a sheet or modal passes `onClose`.
   [`PaneContext`](../../apps/mobile/src/components/ui/Pane.tsx) tells the bar which column it is
   in, so it adds that column's controls, such as the sidebar toggle. Where content meets the bar
   comes from [`useBarInset`](../../apps/mobile/src/components/ui/useBarInset.ts). Chrome
   branches by platform only here.
5. **Native.** On iOS 26, the columns are `UISplitViewController` columns with a navigation bar
   each. On Android and on iPadOS 18–25, the shell draws the same columns in JS from the window
   and hinge metrics. Android never shows the native stack header; every bar is drawn in-tree.

Platform splits live in layers 1, 2 and 4, as `.ios` and `.android` files.

## Traps

- iPadOS 18–25 runs the JS columns, and the iOS deployment target is 18. Code that looks
  Android-only in the JS column path is still live on those iPads.
- Android renders `Home` twice: in the sidebar column and as the root of the content stack. The
  sidebar copy is never the focused route, so hooks that gate on focus (such as Back handling)
  must also accept `usePaneRole() === "sidebar"`.
- Modals and full-screen pages are presented over the columns and render with no pane role, so
  they get no column chrome.
- On iOS each inspector pane is a native screen of its own, and only the active one is attached.
  A pane hidden with opacity still has its native bar, toolbar and scroll view in the window,
  and UIKit shows them over the visible pane.
- A route opened from the inspector sheet must wait for the sheet to close, through
  `InspectorSheetContext`. Presenting over a closing sheet races its dismissal on iOS.

## Choice controls in the Nitro client

What decides the control is the kind of choice, not the page it is on:

- **On or off** is a switch.
- **One from a short, fixed set** is a `ChoiceMenuRow`: the row shows the current value and its menu
  explains the options.
- **One from a list that is long, grows, or needs a search** (languages, branches, threads,
  environments) is a list with a checkmark, usually on a page or sheet the row opens.
- **One the user has to see to choose** (color swatches, access levels with an explanation each) is a
  checkmark list on the page.
- **Several** is a list with circles (`ChoiceRow` with `multiple`), never a menu, which closes on the
  first pick. A plain checkmark says only one can be picked.

## Bottom insets in the Nitro client

`apps/mobile-nitro` draws its own tab bars, so the system safe area alone cannot place anything at
the bottom. Native code decides what covers a screen, and feature code asks
[`ui/bottomInsets.ts`](../../apps/mobile-nitro/src/ui/bottomInsets.ts) (`useSafeArea` has no
bottom edge):

- **The screen's bottom safe area includes the app's chrome over it.** On iOS, the floating tab
  bar is added to tab roots' `additionalSafeAreaInsets` (`ComposeTab.syncTabRootInsets`). On
  Android, the docked bar takes layout space, and `FloatingChrome` in the renderer patch counts the
  compose button over a screen. A feature never adds a bar's or a button's height.
- **A tab bar beside content is a line, not an inset.** Beside the iPhone Duo's rail, and beside an
  Android split's sidebar bar, bottom chrome ends level with the bar instead of above it.
  `bottomBarLine()` reports that line; `useFloatingBottom` applies it. The unfolded Duo's sidebar
  has its own search toolbar on that line, so chrome and list ends there clear the toolbar. The
  sidebar's safe area falls short of the toolbar's glass and touch area, so `bottomInsets.ts` treats
  the toolbar as a minimum there. Do not pad lists for it elsewhere.
- **Views hosted outside a screen** (window-level toasts and pills) cannot read a screen's safe
  area. On iOS they ask `BottomChrome.restingLine`, which measures the same bar and rail.

Inside a `KeyboardInset`, keep the resting gap above the safe area: the keyboard lift measures from
it, and on iOS the inset view lowers its last child to the rail line itself.
