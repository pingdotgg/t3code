import * as Effect from "effect/Effect";

import { runtime } from "../lib/runtime";
import * as MobilePreferences from "./mobile-preferences";
import * as MobileStorage from "./mobile-storage";

export type { Preferences } from "./mobile-preferences";
export type { AgentAwarenessRegistrationRecord, RecentThreadShortcut } from "./mobile-storage";
export { MobilePreferencesLoadError, MobilePreferencesSaveError } from "./mobile-preferences";
export {
  MobileDeviceIdGenerationError,
  MobileStorageDecodeError,
  MobileStorageEncodeError,
} from "./mobile-storage";
export { MobileSecureStorageError } from "./mobile-secure-storage";

const runStorage = <A, E>(
  use: (storage: MobileStorage.MobileStorage["Service"]) => Effect.Effect<A, E>,
) => runtime.runPromise(MobileStorage.MobileStorage.pipe(Effect.flatMap(use)));

const runPreferences = <A, E>(
  use: (store: MobilePreferences.MobilePreferencesStore["Service"]) => Effect.Effect<A, E>,
) => runtime.runPromise(MobilePreferences.MobilePreferencesStore.pipe(Effect.flatMap(use)));

export const loadPreferences = () => runPreferences((store) => store.load);
export const reconcilePreferencesFallback = () =>
  runPreferences((store) => store.reconcileFallback);
export const savePreferencesPatch = (patch: Partial<MobilePreferences.Preferences>) =>
  runPreferences((store) => store.savePatch(patch));
export const updatePreferences = (
  transform: (current: MobilePreferences.Preferences) => Partial<MobilePreferences.Preferences>,
) => runPreferences((store) => store.update(transform));

const workspaceSelectionEnvironmentClearedListeners = new Set<(environmentId: string) => void>();

export function registerWorkspaceSelectionEnvironmentClearedListener(
  listener: (environmentId: string) => void,
): () => void {
  workspaceSelectionEnvironmentClearedListeners.add(listener);
  return () => {
    workspaceSelectionEnvironmentClearedListeners.delete(listener);
  };
}

export async function clearWorkspaceSelectionsPreferencesForEnvironment(
  environmentId: string,
): Promise<void> {
  for (const listener of workspaceSelectionEnvironmentClearedListeners) {
    listener(environmentId);
  }
  const current = await loadPreferences();
  if (current.workspaceSelections === undefined) return;
  const initial = MobilePreferences.stripWorkspaceSelectionsForEnvironment(
    current.workspaceSelections,
    environmentId,
  );
  if (!initial.changed) return;
  await updatePreferences((latest) => {
    if (latest.workspaceSelections === undefined) return {};
    const stripped = MobilePreferences.stripWorkspaceSelectionsForEnvironment(
      latest.workspaceSelections,
      environmentId,
    );
    return stripped.changed ? { workspaceSelections: stripped.next } : {};
  });
}

export const loadOrCreateAgentAwarenessDeviceId = () =>
  runStorage((storage) => storage.loadOrCreateAgentAwarenessDeviceId);
export const loadAgentAwarenessDeviceId = () =>
  runStorage((storage) => storage.loadAgentAwarenessDeviceId);
export const loadAgentAwarenessRegistrationRecord = () =>
  runStorage((storage) => storage.loadAgentAwarenessRegistrationRecord);
export const saveAgentAwarenessRegistrationRecord = (
  record: MobileStorage.AgentAwarenessRegistrationRecord,
) => runStorage((storage) => storage.saveAgentAwarenessRegistrationRecord(record));
export const clearAgentAwarenessRegistrationRecord = () =>
  runStorage((storage) => storage.clearAgentAwarenessRegistrationRecord);

export const loadRecentThreadShortcuts = () =>
  runStorage((storage) => storage.loadRecentThreadShortcuts);
export const saveRecentThreadShortcuts = (
  threads: ReadonlyArray<MobileStorage.RecentThreadShortcut>,
) => runStorage((storage) => storage.saveRecentThreadShortcuts(threads));
