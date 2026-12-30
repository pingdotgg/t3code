import { requireNativeView } from "expo";
import type { ReactNode } from "react";
import { Platform, type ViewProps } from "react-native";

const NativeGuard =
  Platform.OS === "android" ? requireNativeView<ViewProps>("T3SelectionScrollGuard") : null;

/**
 * Keeps the page still while a long press selects Markdown on Android. Every scroll view needs it
 * around its Markdown, except one that sets `scrollsChildToFocus={false}` as the thread feed does.
 */
export function SelectionScrollGuard(props: { readonly children: ReactNode }) {
  return NativeGuard ? (
    <NativeGuard style={{ flexShrink: 1, minWidth: 0 }}>{props.children}</NativeGuard>
  ) : (
    props.children
  );
}
