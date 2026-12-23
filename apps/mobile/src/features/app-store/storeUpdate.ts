import {
  createHourlyCheck,
  fetchAppStoreUpdate,
  storePageUrl,
} from "@t3tools/client-runtime/app-store";
import * as Atom from "effect/reactivity/Atom";
import { requireNativeModule } from "expo";
import * as Application from "expo-application";
import Constants from "expo-constants";
import { Platform } from "react-native";

import { subscribeAppActive } from "../../lib/appState";
import { whenLaunchSettled } from "../../lib/launchSettled";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { appAtomRegistry } from "../../state/atom-registry";

export const storePlatform = Platform.OS === "ios" ? "ios" : "android";

/** Only the production app is in the stores; the store pages belong to it, not to this fork. */
export const hasStoreListing = Constants.expoConfig?.extra?.appVariant === "production";

/** The newer store release this device can install, or null. */
export const storeUpdateAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:store-update"),
);

async function readStoreUpdate(): Promise<string | null> {
  if (Platform.OS === "android") {
    const playStore = requireNativeModule<{ readVersionCode: () => Promise<number | null> }>(
      "T3StoreUpdate",
    );
    const versionCode = await playStore.readVersionCode();
    return versionCode === null ? null : String(versionCode);
  }
  // The binary's own version: an over-the-air update can change the one in the Expo config.
  const { applicationId, nativeApplicationVersion } = Application;
  if (applicationId === null || nativeApplicationVersion === null) return null;
  return fetchAppStoreUpdate({
    bundleId: applicationId,
    appVersion: nativeApplicationVersion,
    osVersion: String(Platform.Version),
  });
}

export function installStoreUpdateChecks(): () => void {
  if (!hasStoreListing) return () => undefined;
  const check = createHourlyCheck(async () => {
    appAtomRegistry.set(storeUpdateAtom, await readStoreUpdate());
  });
  void whenLaunchSettled().then(check);
  return subscribeAppActive(check);
}

export function openStorePage(): void {
  void tryOpenExternalUrl(storePageUrl(storePlatform));
}
