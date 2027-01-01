import { useNavigation } from "@react-navigation/native";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { useEnvironmentPreviewTunnelOff } from "../../state/entities";
import { useOpenThreadInspector } from "../threads/thread-inspector-navigation";
import { loopbackUrlForDevice } from "./browserTabs";

/** Opens an environment's localhost page on this device: in the inspector pane where there is one. */
export function useOpenLocalPreview() {
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  return (source: { readonly environmentId: string; readonly threadId?: string }, url: string) => {
    const { environmentId, threadId } = source;
    if (
      threadId !== undefined &&
      openInspector(
        { environmentId, threadId },
        { type: "localPreview", environmentId, threadId, url },
      )
    )
      return;
    navigation.navigate("ThreadLocalPreview", { environmentId, url });
  };
}

/**
 * Opens a link from an environment's HTML when it names localhost, and says whether it did. Without
 * a `threadId` the page opens over the current screen, so Back returns to the file.
 */
export function useOpenLoopbackLink(environmentId: EnvironmentId | null, threadId?: string) {
  const openLocalPreview = useOpenLocalPreview();
  const tunnelOff = useEnvironmentPreviewTunnelOff(environmentId);
  return (url: string): boolean => {
    const loopback = environmentId === null || tunnelOff ? null : loopbackUrlForDevice(url);
    if (environmentId === null || loopback === null) return false;
    openLocalPreview(
      { environmentId: String(environmentId), ...(threadId === undefined ? {} : { threadId }) },
      loopback,
    );
    return true;
  };
}
