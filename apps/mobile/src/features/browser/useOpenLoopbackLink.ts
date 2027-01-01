import { useNavigation } from "@react-navigation/native";
import { loopbackUrlForDevice } from "@t3tools/client-runtime/preview/loopback-url";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { readEnvironmentPreviewTunnelOff } from "../../state/entities";

/**
 * Opens a link from an environment's HTML when it names localhost, and says whether it did: with
 * `open`, else over the current screen so Back returns to the file.
 */
export function useOpenLoopbackLink(
  environmentId: EnvironmentId | null,
  open?: (url: string) => void,
) {
  const navigation = useNavigation();
  return (url: string): boolean => {
    if (environmentId === null) return false;
    // Read at press time so a config push does not re-render every mounted page.
    const loopback = loopbackUrlForDevice(url, readEnvironmentPreviewTunnelOff(environmentId));
    if (loopback === null) return false;
    if (open) open(loopback);
    else navigation.navigate("ThreadLocalPreview", { environmentId, url: loopback });
    return true;
  };
}
