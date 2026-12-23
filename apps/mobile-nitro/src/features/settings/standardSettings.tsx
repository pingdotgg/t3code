import type { ComponentType } from "react";
import { Platform } from "nitro-ui-core";

import { NavigationBar } from "../../ui/NavigationBar.tsx";

/** Matches apps/mobile's pageRoute({ itemStyle: "standard" }) on iOS Settings pages without their own NavigationBar. */
export function standardSettings<P extends object>(Component: ComponentType<P>): ComponentType<P> {
  return function StandardSettingsScreen(props: P) {
    return (
      <>
        {Platform.OS === "ios" ? <NavigationBar itemStyle="standard" /> : null}
        <Component {...props} />
      </>
    );
  };
}
