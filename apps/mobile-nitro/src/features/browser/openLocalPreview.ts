import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { useCallback } from "react";

import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readEnvironmentPreviewTunnelOff } from "../../state/preview.ts";
import { loopbackUrlForDevice } from "./browserTabs.ts";

/** apps/mobile's useOpenLocalPreview: an environment's localhost page in this device's webview. */
export function openLocalPreview(
  navigation: StackNavigationProp<DetailRoutes>,
  source: { readonly environmentId: EnvironmentId; readonly threadId?: ThreadId },
  url: string,
) {
  navigation.push("ThreadLocalPreview", { environmentId: source.environmentId, url });
}

/**
 * The link handler of a document viewer outside a thread's messages. The browser would open the
 * device's own localhost, so the environment's localhost pages open through its tunnel.
 */
export function useOpenDocumentLink(environmentId: EnvironmentId): (url: string) => void {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return useCallback(
    (url) => {
      const deviceUrl = readEnvironmentPreviewTunnelOff(environmentId)
        ? null
        : loopbackUrlForDevice(url);
      if (deviceUrl === null) openUrl(url);
      else openLocalPreview(navigation, { environmentId }, deviceUrl);
    },
    [navigation, environmentId],
  );
}
