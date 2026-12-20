import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { msg } from "gt-i18n";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m } from "../../i18n/messages.ts";
import { isIOSBefore } from "../../platform/iosVersion.ts";
import type { DetailRoutes } from "../../routes.ts";
import { previewEnvironment, readEnvironmentPreviewTunnelOff } from "../../state/preview.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import type { ThreadInspectorPreviewTarget } from "../thread/threadInspectorContext.ts";

// iOS 16 can't proxy WebKit requests. Keep loopback links in the server browser even
// when the environment disables its tunnel, since Safari would reach the phone instead.
export function shouldOpenLoopbackExternally(environmentId: EnvironmentId): boolean {
  return !isIOSBefore(17) && readEnvironmentPreviewTunnelOff(environmentId);
}

export async function openLocalPreview(
  navigation: StackNavigationProp<DetailRoutes>,
  { environmentId, threadId }: ScopedThreadRef,
  url: string,
  openInspector?: ((target: ThreadInspectorPreviewTarget) => void) | null,
) {
  if (!isIOSBefore(17)) {
    if (openInspector) openInspector({ type: "localPreview", environmentId, url });
    else navigation.push("ThreadLocalPreview", { environmentId, url });
    return;
  }

  const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
  if (
    config?.environment.capabilities.serverBrowser !== true ||
    !appAtomRegistry.get(previewEnvironment.open.permissionAtom(environmentId))
  ) {
    alert(m(msg("Could not open this address")), m(msg("This device can't open localhost pages")));
    return;
  }
  const result = await runAtomCommand(appAtomRegistry, previewEnvironment.open, {
    environmentId,
    input: { threadId, url, runtime: "server" },
  });
  if (!navigation.isFocused()) return;
  if (result._tag !== "Success" || result.value.runtime !== "server") {
    alert(m(msg("Could not open this address")), url);
    return;
  }
  navigation.push("ThreadBrowserPreview", { environmentId, threadId, tabId: result.value.tabId });
}
