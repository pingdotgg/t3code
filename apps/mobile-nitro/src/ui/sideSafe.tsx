import type { ComponentType } from "react";
import { useSafeAreaInsets, View } from "react-nitro-renderer";

const wrapped = new WeakMap<ComponentType<never>, ComponentType<never>>();

/**
 * A leaf screen kept clear of the side safe area, such as the iPhone Duo's system rail. Screens
 * pad their own top and bottom. Screens that host a navigator stay unwrapped: their nested
 * screens get the same side inset and would pad twice.
 */
export function sideSafe<Props extends object>(Screen: ComponentType<Props>): ComponentType<Props> {
  const cached = wrapped.get(Screen as ComponentType<never>);
  if (cached !== undefined) return cached as ComponentType<Props>;
  function SideSafeScreen(props: Props) {
    const insets = useSafeAreaInsets();
    return (
      <View layout={{ flex: 1, paddingLeft: insets.left, paddingRight: insets.right }}>
        <Screen {...props} />
      </View>
    );
  }
  wrapped.set(Screen as ComponentType<never>, SideSafeScreen as ComponentType<never>);
  return SideSafeScreen;
}
