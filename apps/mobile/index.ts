// Must stay first: the render counter and behavior probe wrap the DevTools hook before any React commit.
import "./src/features/development/render-counter-entry";
import "./src/features/development/behavior-probe-entry";
import "./src/connection/android-network-warmup";
// Crash reporting and launch connections can load GT, whose IntlCache captures Intl constructors at import time.
import "./src/i18n/intl-polyfills";
import "./src/features/files/text-decoder-polyfill";
// Record errors thrown while the rest of the app loads.
import "./src/features/observability/observe";
// Before Expo boot and UI packages: saved environments start to connect while they evaluate. App loads later.
import { AppRoot } from "./src/AppRoot";
import { registerRootComponent } from "expo";
import "./src/keepSplashScreen";
import "react-native-gesture-handler";
import { LogBox } from "react-native";
import { featureFlags } from "react-native-screens";

// Enables iOS FormSheet sizing for nested native stacks in non-fitToContents sheets.
featureFlags.experiment.synchronousScreenUpdatesEnabled = true;

if (process.env.EXPO_PUBLIC_SHOWCASE === "1") {
  LogBox.ignoreAllLogs();
}

registerRootComponent(AppRoot);
