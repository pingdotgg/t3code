import { tunnelledLoopbackUrl } from "@t3tools/client-runtime/loopback-links";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { openUrl } from "../../platform/native.ts";
import type { DetailRoutes } from "../../routes.ts";
import { readEnvironmentPreviewTunnelOff } from "../../state/preview.ts";

/** apps/mobile's useOpenLocalPreview: an environment's localhost page in this device's webview. */
export function openLocalPreview(
  navigation: StackNavigationProp<DetailRoutes>,
  source: { readonly environmentId: EnvironmentId; readonly threadId?: ThreadId },
  url: string,
) {
  navigation.push("ThreadLocalPreview", { environmentId: source.environmentId, url });
}

/**
 * For web links in a rendered page: an environment's localhost page opens over it, since the system
 * browser would open this device's own localhost. Any other link opens in the browser.
 */
export function useOpenPageLink(environmentId: EnvironmentId) {
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  return (href: string) => {
    const url = tunnelledLoopbackUrl(href, readEnvironmentPreviewTunnelOff(environmentId));
    if (url === null) openUrl(href);
    else openLocalPreview(navigation, { environmentId }, url);
  };
}
