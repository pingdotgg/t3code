/** Applies the active organization's themes and defaults to this browser. */
import {
  type AppliedOrgDefaults,
  appliedOrgDefaultsOf,
  orgDefaultsToApply,
} from "@t3tools/client-runtime/cabricode-org-workspace-defaults";
import {
  createRemoteOrgDefaultsAtom,
  followOrgDefaults,
} from "@t3tools/client-runtime/state/cabricodeOrgWorkspaceDefaults";

import { localSidebarRowLayoutSetAt } from "../hooks/useDefaultTheme";
import { ensureClientSettingsHydrated, persistClientSettingsUpdate } from "../hooks/useSettings";
import {
  getThemeSnapshot,
  readStoredTheme,
  refreshTheme,
  setAppearanceMode,
  setTheme,
} from "../hooks/useTheme";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { cabricodeAccount, cloudHttpAtomRuntime, cloudRelayUrl } from "./cabricodeAccount";
import {
  ORG_DEFAULTS_STORAGE_KEY,
  orgDefaultsAtom,
  readStoredOrgDefaults,
  storeOrgDefaults,
  syncOrgDefaultsFromStorage,
} from "./cabricodeOrgDefaultsState";

const APPLIED_STORAGE_KEY = "cabricode:org-defaults-applied:v1";

const remoteOrgDefaultsAtom = createRemoteOrgDefaultsAtom(cloudHttpAtomRuntime, {
  label: "cabricode",
  relayUrl: cloudRelayUrl,
  activeOrgAtom: cabricodeAccount.activeOrgAtom,
});

/** Null when storage cannot be read: then nothing applies, rather than everything each time. */
function readApplied(): AppliedOrgDefaults | null {
  try {
    return appliedOrgDefaultsOf(
      JSON.parse(window.localStorage.getItem(APPLIED_STORAGE_KEY) ?? "{}"),
    );
  } catch {
    return null;
  }
}

function adoptOrgDefaults(): void {
  const applied = readApplied();
  const defaults = appAtomRegistry.get(orgDefaultsAtom);
  const next = applied && orgDefaultsToApply({ defaults, applied, themeId: readStoredTheme() });
  if (!next) return;
  if (next.appearance && !setAppearanceMode(next.appearance)) return;
  if (next.theme) {
    const { id, ownAppearance } = next.theme;
    // The stock theme keeps the person's own light, dark or system mode.
    if (!setTheme(id === "" ? getThemeSnapshot().appearanceMode : id)) return;
    if (ownAppearance && !setAppearanceMode(ownAppearance)) return;
  }
  try {
    window.localStorage.setItem(APPLIED_STORAGE_KEY, JSON.stringify(next.applied));
  } catch {
    return;
  }
  const { layout } = next;
  if (!layout) return;
  void ensureClientSettingsHydrated()
    .then(() =>
      persistClientSettingsUpdate((settings) => ({
        ...settings,
        sidebarRowLayout: layout.layout,
        sidebarRowLayoutSetAt: localSidebarRowLayoutSetAt(),
      })),
    )
    .catch(() => undefined);
}

/** Start it after the environment theme's repaint, which also paints an org's changed theme. */
export function startOrgThemeAdoption(): () => void {
  const follower = followOrgDefaults({
    registry: appAtomRegistry,
    remoteAtom: remoteOrgDefaultsAtom,
    activeOrgAtom: cabricodeAccount.activeOrgAtom,
    read: readStoredOrgDefaults,
    save: storeOrgDefaults,
  });
  const apply = () => {
    adoptOrgDefaults();
    // Enforcing a theme, or no longer, changes what is painted without changing a preference.
    refreshTheme({ preservePreview: true });
  };
  const onStorage = (event: StorageEvent) => {
    if (event.key === ORG_DEFAULTS_STORAGE_KEY || event.key === null) {
      syncOrgDefaultsFromStorage();
    }
  };
  const unsubscribe = appAtomRegistry.subscribe(orgDefaultsAtom, apply);
  window.addEventListener("storage", onStorage);
  window.addEventListener("focus", follower.refreshIfOld);
  adoptOrgDefaults();
  return () => {
    unsubscribe();
    follower.stop();
    window.removeEventListener("storage", onStorage);
    window.removeEventListener("focus", follower.refreshIfOld);
  };
}
