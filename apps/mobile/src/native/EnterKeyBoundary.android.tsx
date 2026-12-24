import { requireNativeView } from "expo";
import type { ViewProps } from "react-native";

import type { EnterKeyBoundaryProps } from "./EnterKeyBoundary";

const NativeEnterKeyView = requireNativeView<ViewProps & { readonly onEnter: () => void }>(
  "T3EnterKey",
);

export function EnterKeyBoundary(props: EnterKeyBoundaryProps) {
  if (!props.onEnter) return props.children;
  return <NativeEnterKeyView onEnter={props.onEnter}>{props.children}</NativeEnterKeyView>;
}
