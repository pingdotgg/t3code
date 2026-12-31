import { useNavigation } from "@react-navigation/native";
import { isPreviewTunnelOff, tunnelledLoopbackUrl } from "@t3tools/client-runtime/loopback-links";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useOpenThreadInspector } from "../threads/thread-inspector-navigation";

/** Opens an environment's localhost page on this device: in the inspector pane where there is one. */
export function useOpenLocalPreview() {
  const navigation = useNavigation();
  const openInspector = useOpenThreadInspector();
  return (source: { readonly environmentId: string; readonly threadId: string }, url: string) => {
    if (openInspector(source, { type: "localPreview", ...source, url })) return;
    navigation.navigate("ThreadLocalPreview", { environmentId: source.environmentId, url });
  };
}

/**
 * For links in a rendered file: opens an environment's localhost page over the file, and returns
 * false for any other link. The system browser would open this device's own localhost.
 */
export function useOpenLoopbackLink(environmentId: EnvironmentId | null) {
  const navigation = useNavigation();
  return (href: string): boolean => {
    if (environmentId === null) return false;
    const config = appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId));
    const url = tunnelledLoopbackUrl(href, isPreviewTunnelOff(config));
    if (url === null) return false;
    navigation.navigate("ThreadLocalPreview", { environmentId: String(environmentId), url });
    return true;
  };
}
