import type { EnvironmentId, PluginManifest, PluginSettingField } from "@t3tools/contracts";
import { useAtom, useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { useEnvironmentPlugins } from "../state/plugins";

type Contributions = NonNullable<PluginManifest["contributes"]>;

export function usePluginPreferences<K extends keyof Contributions>(
  environmentId: EnvironmentId | null,
  capability: K,
) {
  const { data, error, supported, canRead } = useEnvironmentPlugins(environmentId);
  if (!supported || !canRead || error) return [];
  return (data?.installed ?? []).flatMap(({ enabled, manifest }) => {
    const value = manifest.contributes?.[capability];
    return enabled && value !== undefined ? [{ manifest, value }] : [];
  });
}

const devicePreferenceAtom = Atom.family((key: string) => {
  const storageKey = `t3code.plugin.preference.${key}`;
  return Atom.writable(
    (get) => {
      try {
        const storage = window.localStorage;
        const onStorage = (event: StorageEvent) => {
          if (event.storageArea === storage && (event.key === storageKey || event.key === null)) {
            get.setSelf(event.newValue ?? "");
          }
        };
        window.addEventListener("storage", onStorage);
        get.addFinalizer(() => window.removeEventListener("storage", onStorage));
        return storage.getItem(storageKey) ?? "";
      } catch {
        return "";
      }
    },
    (ctx, value: string) => {
      try {
        if (value) localStorage.setItem(storageKey, value);
        else localStorage.removeItem(storageKey);
      } catch {
        // Preferences are still available in memory when storage is blocked.
      }
      ctx.setSelf(value);
    },
  ).pipe(Atom.keepAlive);
});

export function useDevicePluginPreference(key: string) {
  return useAtom(devicePreferenceAtom(key));
}

export function useDevicePluginPreferenceValue(key: string) {
  return useAtomValue(devicePreferenceAtom(key));
}

export function readDevicePluginPreference(key: string) {
  return appAtomRegistry.get(devicePreferenceAtom(key));
}

export function pluginSettingKey(
  environmentId: EnvironmentId,
  pluginId: string,
  field: PluginSettingField,
) {
  return JSON.stringify([
    "view-setting",
    field.scope === "environment" ? environmentId : null,
    pluginId,
    field.id,
  ]);
}

const devicePreferencesAtom = Atom.family((serializedKeys: string) => {
  const keys: string[] = JSON.parse(serializedKeys);
  return Atom.make((get) => keys.map((key) => get(devicePreferenceAtom(key))));
});

export function useDevicePluginPreferenceValues(keys: readonly string[]) {
  return useAtomValue(devicePreferencesAtom(JSON.stringify(keys)));
}
