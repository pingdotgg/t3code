import { startAcpRegistryIconPrefetch } from "@t3tools/client-runtime/acp-registry-icons";
import { Image, type ImageRef } from "expo-image";

import { appAtomRegistry } from "../state/atom-registry";
import { environmentPresentations } from "../state/presentation";
import { whenLaunchSettled } from "./launchSettled";

export const PROVIDER_ICON_COLORS = { light: "#171717", dark: "#e5e5e5" };

// 24pt at 3x, the largest slot in the model picker.
const ICON_PIXELS = 72;
const decodedIcons = new Map<string, ImageRef>();

/** The prefetched icon, which expo-image draws at once; a URL source loads anew in every view. */
export const decodedAcpRegistryIcon = (url: string, color: string): ImageRef | undefined =>
  decodedIcons.get(`${color} ${url}`);

export function installAcpRegistryIconPrefetch(): () => void {
  return startAcpRegistryIconPrefetch({
    registry: appAtomRegistry,
    providersByEnvironmentAtom: environmentPresentations.providersByEnvironmentAtom,
    prefetch: async (url) => {
      await whenLaunchSettled();
      for (const tintColor of Object.values(PROVIDER_ICON_COLORS)) {
        // Tinted here: iOS may apply a view's tintColor after it has drawn a decoded source.
        const icon = await Image.loadAsync(url, {
          maxWidth: ICON_PIXELS,
          maxHeight: ICON_PIXELS,
          tintColor,
        });
        decodedIcons.set(`${tintColor} ${url}`, icon);
      }
    },
  });
}
