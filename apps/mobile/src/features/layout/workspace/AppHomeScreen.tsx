import { View } from "react-native";

import { KinHomeScreen } from "../../chats/KinHomeScreen";
import { KinUpdateScreen, useKinAppScreen } from "../../chats/KinUpdateScreen";
import { useKinHome } from "../../chats/state/kinHome";
import { WorkspaceRootScreen } from "./WorkspaceRootScreen";

/**
 * Home is the coding workspace, or only Kin: in a Kin-only build, on a phone that holds nothing
 * but a teammate's session, and wherever a host runs Kin.
 */
export function AppHomeScreen() {
  const home = useKinHome();
  if (home === "loading") return <HomeLoading />;
  return home === "kin" ? <KinAppHome /> : <WorkspaceRootScreen />;
}

/** Kin's home, unless the host needs a newer app than this one; the coding workspace never is. */
function KinAppHome() {
  const screen = useKinAppScreen();
  switch (screen._tag) {
    case "checking":
      return <HomeLoading />;
    case "home":
      return <KinHomeScreen hostOlder={screen.hostOlder} />;
    default:
      return <KinUpdateScreen screen={screen} />;
  }
}

const HomeLoading = () => <View className="flex-1 bg-screen" />;
