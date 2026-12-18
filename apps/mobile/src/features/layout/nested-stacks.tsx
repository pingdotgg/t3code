import { NavigationContainer, NavigationIndependentTree } from "@react-navigation/native";
import type { ReactNode } from "react";
import { Platform } from "react-native";

import { useMobileNavigationTheme } from "../../lib/useMobileNavigationTheme";
import { createV5StackNavigator } from "../../native/createV5StackNavigator";
import type { AppScreenOptions } from "../../native/glass-header-options";
import { pageRoute } from "./route-options";

const Standalone = createV5StackNavigator<{ Standalone: undefined }>();

/**
 * One native stack screen outside the app's navigation tree, for content that needs a native bar
 * but is not a route: a popover, or a column the workspace hosts. Its bar is set from inside with
 * AppBar or SheetHeader like any screen.
 */
export function StandaloneStack(props: {
  readonly surface?: "screen" | "sidebar";
  readonly options?: AppScreenOptions;
  readonly children: ReactNode;
}) {
  const navigationTheme = useMobileNavigationTheme(props.surface);
  return (
    <NavigationIndependentTree>
      <NavigationContainer theme={navigationTheme}>
        <Standalone.Navigator
          screenOptions={{
            ...pageRoute({ itemStyle: "standard" }),
            contentStyle: { backgroundColor: "transparent" },
            headerShown: Platform.OS !== "android",
            ...props.options,
          }}
        >
          <Standalone.Screen name="Standalone">{() => props.children}</Standalone.Screen>
        </Standalone.Navigator>
      </NavigationContainer>
    </NavigationIndependentTree>
  );
}
