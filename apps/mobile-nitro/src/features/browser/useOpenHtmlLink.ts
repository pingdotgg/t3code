import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readEnvironmentPreviewTunnelOff } from "../../state/preview.ts";
import { useThreadInspectorPreviewOpener } from "../thread/threadInspectorContext.ts";
import { loopbackUrlForDevice } from "./browserTabs.ts";
import { openLocalPreview } from "./openLocalPreview.ts";

/** Opens a link from an environment's HTML: its localhost through the tunnel, the rest in Safari. */
export function useOpenHtmlLink(environmentId: EnvironmentId) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const openInspectorPreview = useThreadInspectorPreviewOpener();
  return (url: string) => {
    const loopback = readEnvironmentPreviewTunnelOff(environmentId)
      ? null
      : loopbackUrlForDevice(url);
    if (loopback === null) openUrl(url);
    else if (openInspectorPreview !== null)
      openInspectorPreview({ type: "localPreview", environmentId, url: loopback });
    else openLocalPreview(navigation, { environmentId }, loopback);
  };
}
