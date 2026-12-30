/** Applies the active organization's themes and defaults to this app. */
import { appliedOrgDefaultsOf } from "@t3tools/client-runtime/cabricode-org-workspace-defaults";
import { createRemoteOrgDefaultsAtom } from "@t3tools/client-runtime/state/cabricodeOrgWorkspaceDefaults";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { sidebarRowLayoutEditedAt } from "@t3tools/client-runtime/thread-row-layout";
import * as Atom from "effect/reactivity/Atom";
import { AppState } from "react-native";

import { resolveMobileThemeIds } from "../../lib/mobileTheme";
import * as Runtime from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import { orgDefaults, storeOrgDefaults } from "../../state/cabricodeOrgDefaults";
import { saveMobilePreferences } from "../../state/preferences";
import { cabricodeAccount } from "./cabricodeAccount";
import { resolveCloudPublicConfig } from "./publicConfig";

const remoteAtom = createRemoteOrgDefaultsAtom(Atom.runtime(Runtime.layer), {
  label: "mobile:cabricode",
  relayUrl: () => resolveCloudPublicConfig().relay.url ?? "",
  activeOrgAtom: cabricodeAccount.activeOrgAtom,
});

export const installOrgThemeAdoption = () =>
  orgDefaults.install({
    registry: appAtomRegistry,
    remoteAtom,
    activeOrgAtom: cabricodeAccount.activeOrgAtom,
    saveStored: storeOrgDefaults,
    adopt: (patchFor) =>
      void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
        transform: (current) => {
          const themeIds = resolveMobileThemeIds(current);
          const patch = patchFor({
            themeIds,
            applied: appliedOrgDefaultsOf(current.orgDefaultsApplied),
          });
          if (!patch) return {};
          const { themes, appearance, threadRowLayout, applied } = patch;
          const { light, dark } = { ...themeIds, ...themes };
          return {
            orgDefaultsApplied: applied,
            ...(themes && { lightThemeId: light, darkThemeId: dark, themeId: light }),
            ...(appearance && { themeMode: appearance }),
            ...(threadRowLayout && {
              threadRowLayout,
              threadRowLayoutSetAt: sidebarRowLayoutEditedAt(
                current.threadRowLayoutSetAt ?? "",
                new Date().toISOString(),
              ),
            }),
          };
        },
      }),
    onForeground: (listener) => {
      const subscription = AppState.addEventListener("change", (state) => {
        if (state === "active") listener();
      });
      return () => subscription.remove();
    },
  });
