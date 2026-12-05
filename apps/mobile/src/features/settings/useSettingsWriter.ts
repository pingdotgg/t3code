import { useAtomValue } from "@effect/atom-react";
import {
  applyPendingServerSettingsWrites,
  type PendingServerSettingsEnvironment,
} from "@t3tools/client-runtime/state/pending-settings-writes";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ServerSettingsPatch } from "@t3tools/contracts";
import { useGT } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { appAtomRegistry } from "../../state/atom-registry";
import { environmentServerConfigsAtom, serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import {
  createMobileSettingsWriteQueue,
  pendingMobileSettingsWritesAtom,
  type MobileSettingsWriteEntry,
} from "./pending-server-settings";
import type { ScopedMobileSettingsTarget } from "./settings-scoped-server";

const readAuthoritativeSettings = (environmentId: EnvironmentId) =>
  appAtomRegistry.get(environmentServerConfigsAtom).get(environmentId)?.settings ?? null;

const mobileSettingsWriteQueue = createMobileSettingsWriteQueue({
  readSettings: readAuthoritativeSettings,
  updatePendingWrites: (update) => appAtomRegistry.update(pendingMobileSettingsWritesAtom, update),
});

export function __resetMobileSettingsWriterForTests() {
  mobileSettingsWriteQueue.reset();
  appAtomRegistry.set(pendingMobileSettingsWritesAtom, []);
}

export function useOptimisticSettingsEnvironments<T extends PendingServerSettingsEnvironment>(
  environments: readonly T[],
): readonly T[] {
  const pendingWrites = useAtomValue(pendingMobileSettingsWritesAtom);
  return applyPendingServerSettingsWrites(environments, pendingWrites);
}

export function useSettingsWriter() {
  const gt = useGT();
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "environment settings update",
    reportFailure: true,
  });

  return async (
    targets: readonly ScopedMobileSettingsTarget[],
    planWrites: (
      targets: readonly ScopedMobileSettingsTarget[],
    ) => readonly MobileSettingsWriteEntry[],
  ) => {
    const outcomes = await mobileSettingsWriteQueue.run(targets, planWrites, (entry) =>
      updateSettings({
        environmentId: entry.environmentId,
        input: { patch: entry.patch },
      }),
    );
    const failures = outcomes.flatMap(({ environmentId, result }) => {
      if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return [];
      const label =
        targets.find((target) => target.environment.environmentId === environmentId)?.environment
          .label ?? environmentId;
      const error = squashAtomCommandFailure(result);
      return [
        gt`${{ environment: label }}: ${{ error: error instanceof Error ? error.message : String(error) }}`,
      ];
    });
    if (failures.length > 0) {
      Dialog.alert(gt`Could not save settings`, failures.join("\n\n"));
    }
  };
}

export function useDirectSettingsWriter(label: string) {
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label,
    reportFailure: true,
  });

  return (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
    mobileSettingsWriteQueue.runDirect(environmentId, patch, (entry) =>
      updateSettings({
        environmentId: entry.environmentId,
        input: { patch: entry.patch },
      }),
    );
}
