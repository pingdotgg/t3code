import { requireNativeView, requireOptionalNativeModule } from "expo";
import type { NativeSyntheticEvent, ViewProps } from "react-native";

interface SwipeProps extends ViewProps {
  readonly enabled: boolean;
  readonly onSidebarSwipe: () => void;
  readonly onSidebarSwipeActive: (
    event: NativeSyntheticEvent<{ readonly active: boolean }>,
  ) => void;
}

function resolveSwipe() {
  try {
    const module = requireOptionalNativeModule<{
      readonly ViewPrototypes?: { readonly T3NativeControls_SidebarSwipe?: unknown };
    }>("T3NativeControls");
    if (!module?.ViewPrototypes?.T3NativeControls_SidebarSwipe) return null;
    return requireNativeView<SwipeProps>("T3NativeControls", "SidebarSwipe");
  } catch {
    return null;
  }
}
// Older binaries have no such view; their sidebar opens from the screen edge only.
const Swipe = resolveSwipe();

/**
 * Calls `onSwipe` for a swipe toward the trailing edge that starts anywhere in the page around it,
 * unless UIKit moves the sidebar with that swipe itself. `onActiveChange` brackets either kind.
 */
export function NativeSidebarSwipe(props: {
  readonly enabled: boolean;
  readonly onSwipe: () => void;
  readonly onActiveChange: (active: boolean) => void;
}) {
  return Swipe ? (
    <Swipe
      pointerEvents="none"
      enabled={props.enabled}
      onSidebarSwipe={props.onSwipe}
      onSidebarSwipeActive={(event) => props.onActiveChange(event.nativeEvent.active)}
      style={{ position: "absolute", width: 0, height: 0 }}
    />
  ) : null;
}
