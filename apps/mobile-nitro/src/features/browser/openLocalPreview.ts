import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { StackNavigationProp } from "nitro-ui-navigation";

import type { DetailRoutes } from "../../routes.ts";

/** apps/mobile's useOpenLocalPreview: an environment's localhost page in this device's webview. */
export function openLocalPreview(
  navigation: StackNavigationProp<DetailRoutes>,
  source: { readonly environmentId: EnvironmentId; readonly threadId?: ThreadId },
  url: string,
) {
  navigation.push("ThreadLocalPreview", { environmentId: source.environmentId, url });
}
