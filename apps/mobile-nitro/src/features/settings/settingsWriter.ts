import { useAtomValue } from "@effect/atom-react";
import type { ScopedSettingsEnvironment } from "@t3tools/client-runtime/state/scoped-server-settings";
import {
  applyPendingScopedWrites,
  createScopedSettingsWriter,
  pendingScopedWritesAtom,
  scopedSettingsSaveFailure,
  type ScopedSettingsWriter,
} from "@t3tools/client-runtime/state/scoped-settings-writer";

import { m } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";

const saveScopedSettings = createScopedSettingsWriter({
  registry: appAtomRegistry,
  updateSettings: serverEnvironment.updateSettings,
  readSettings: (environmentId) =>
    appAtomRegistry.get(environmentPresentations.presentationsAtom).get(environmentId)?.serverConfig
      ?.settings ?? null,
  hasScope: readEnvironmentScope,
});

/** Saves to each environment, and says which ones failed. Resolves whether all of them saved. */
export async function saveSettings(
  environments: Parameters<ScopedSettingsWriter>[0],
  plan: Parameters<ScopedSettingsWriter>[1],
): Promise<boolean> {
  const failure = scopedSettingsSaveFailure(await saveScopedSettings(environments, plan, m), m);
  if (failure !== null) alert(failure.title, failure.description);
  return failure === null;
}

/** The environments with every settings page's unfinished saves already in them. */
export function useWithPendingSettings<T extends ScopedSettingsEnvironment>(
  environments: readonly T[],
): readonly T[] {
  return applyPendingScopedWrites(environments, useAtomValue(pendingScopedWritesAtom));
}
