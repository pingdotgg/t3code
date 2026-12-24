import { startAcpRegistryIconPrefetch } from "@t3tools/client-runtime/acp-registry-icons";
import { Image } from "expo-image";

import { appAtomRegistry } from "../state/atom-registry";
import { environmentPresentations } from "../state/presentation";
import { whenLaunchSettled } from "./launchSettled";

export function installAcpRegistryIconPrefetch(): () => void {
  return startAcpRegistryIconPrefetch({
    registry: appAtomRegistry,
    providersByEnvironmentAtom: environmentPresentations.providersByEnvironmentAtom,
    prefetch: async (url) => {
      await whenLaunchSettled();
      if (!(await Image.prefetch(url, "memory-disk"))) throw new Error("Icon prefetch failed.");
    },
  });
}
