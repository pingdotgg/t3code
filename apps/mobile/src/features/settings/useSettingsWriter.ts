import { useAtomValue } from "@effect/atom-react";
import type { ScopedSettingsEnvironment } from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  applyPendingScopedWrites,
  createScopedSettingsWriter,
  pendingScopedWritesAtom,
  scopedSettingsSaveFailure,
  type ScopedSettingsWriter,
} from "@t3tools/client-runtime/state/scoped-settings-writer";
import { useMessages } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentPresentations } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { readEnvironmentScope } from "../../state/session";

const saveScopedSettings = createScopedSettingsWriter({
  registry: appAtomRegistry,
  updateSettings: serverEnvironment.updateSettings,
  readSettings: (environmentId) =>
    appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)?.serverConfig
      ?.settings ?? null,
  hasScope: readEnvironmentScope,
});

/** Saves to each environment, and says which ones failed. Resolves whether all of them saved. */
export function useSettingsWriter() {
  const m = useMessages();
  return async (
    environments: Parameters<ScopedSettingsWriter>[0],
    plan: Parameters<ScopedSettingsWriter>[1],
  ) => {
    const failure = scopedSettingsSaveFailure(await saveScopedSettings(environments, plan, m), m);
    if (failure !== null) Dialog.alert(failure.title, failure.description);
    return failure === null;
  };
}

/** The environments with every settings page's unfinished saves already in them. */
export function useWithPendingSettings<T extends ScopedSettingsEnvironment>(
  environments: readonly T[],
): readonly T[] {
  return applyPendingScopedWrites(environments, useAtomValue(pendingScopedWritesAtom));
}
