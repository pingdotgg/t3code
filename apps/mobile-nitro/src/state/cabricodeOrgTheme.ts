/** Applies the active organization's themes and defaults to this app. */
import { createRemoteOrgDefaultsAtom } from "@t3tools/client-runtime/state/cabricodeOrgWorkspaceDefaults";
import { sidebarRowLayoutEditedAt } from "@t3tools/client-runtime/thread-row-layout";

import { RELAY_URL } from "../cloud/config.ts";
import { relayAtomRuntime } from "../connection/runtime.ts";
import { onAppStateChange } from "../platform/deviceSignals.ts";
import { orgDefaults, storeOrgDefaults } from "./cabricodeOrgDefaults.ts";
import { cabricodeAccount } from "./cloud.ts";
import { readPreferences, savePreferences } from "./preferences.ts";
import { appAtomRegistry } from "./registry.ts";

const remoteAtom = createRemoteOrgDefaultsAtom(relayAtomRuntime, {
  label: "nitro:cabricode",
  relayUrl: () => RELAY_URL,
  activeOrgAtom: cabricodeAccount.activeOrgAtom,
});

export const installOrgThemeAdoption = () =>
  orgDefaults.install({
    registry: appAtomRegistry,
    remoteAtom,
    activeOrgAtom: cabricodeAccount.activeOrgAtom,
    saveStored: storeOrgDefaults,
    adopt: (patchFor) => {
      const { lightThemeId, darkThemeId, orgDefaultsApplied, threadRowLayoutSetAt } =
        readPreferences();
      const patch = patchFor({
        themeIds: { light: lightThemeId, dark: darkThemeId },
        applied: orgDefaultsApplied,
      });
      if (!patch) return;
      const { themes, appearance, threadRowLayout, applied } = patch;
      void savePreferences({
        orgDefaultsApplied: applied,
        ...(themes?.light && { lightThemeId: themes.light }),
        ...(themes?.dark && { darkThemeId: themes.dark }),
        ...(appearance && { theme: appearance === "system" ? "auto" : appearance }),
        ...(threadRowLayout && {
          threadRowLayout,
          threadRowLayoutSetAt: sidebarRowLayoutEditedAt(
            threadRowLayoutSetAt,
            new Date().toISOString(),
          ),
        }),
      });
    },
    onForeground: (listener) =>
      onAppStateChange((state) => {
        if (state === "active") listener();
      }),
  });
