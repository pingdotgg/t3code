# Mobile

## Layout and navigation

- Feature screens never branch on width or platform. Keep selection in the [stack](../../apps/mobile/src/Stack.tsx).
  Declare `<Inspector>` and call `showInspector()`. The shell chooses sheet or column.
  iPadOS 18–25 shares JS columns with Android.
- Android mounts Home twice. For Back, accept focus or `usePaneRole() === "sidebar"`.
  Use [selectWorkspaceDetail](../../apps/mobile/src/features/layout/workspace/workspace-detail-selection.ts)
  to replace selection and `StackActions.push` for a Back path. Sidebar transitions also fire for layout changes.
- Attach only the active iOS inspector. Opacity leaves hidden native bars over the visible pane.
  Wait for `InspectorSheetContext` dismissal before opening another route.
- Keep the brand in `headerTitle` or UIKit can turn it into Back. Preserve the
  [screens fork](../../apps/mobile/deps/README.md#react-native-screens)'s title geometry and independent
  header caches. Register scrollers via `NativeScrollViewMarker` or `NativeScrollView`.
  Horizontal lists yield to Back at their leading edge.
- Pin video URLs through token refresh and restore audio without deactivating the shared session.
  Give Quick Look temporary copies. Custom zoom breaks native dismissal. Hold file leases until
  dismissal finishes.

## Development

- Metro bundles pnpm's copy of local modules. Run `vp i` after editing their TypeScript.
- [Hot reload](../../apps/mobile/src/lib/hot-swappable-atom-runtime.ts) must preserve the atom registry
  or mounted listeners disappear. Scope supervisors under it to close late sockets.
- Remove fixed [compiler exceptions](../../apps/mobile/src/reactCompilerCoverage.test.ts) and manual memoization together.
