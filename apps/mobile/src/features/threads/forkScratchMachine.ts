// fork: scratch-machine. A thread without a project starts on the machine picked for the last one, as on web.
import { useAtomValue } from "@effect/atom-react";
import { availableScratchWorkspaceRoot } from "@t3tools/client-runtime/operations/projects";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";

import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";

export function rememberForkScratchMachine(environmentId: EnvironmentId) {
  void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
    forkScratchEnvironmentId: environmentId,
  });
}

/** The remembered machine while it offers threads without a project, else `selected`. */
export function useForkScratchMachine(
  selected: EnvironmentId | null,
  environments: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly connectionState: EnvironmentConnectionPhase;
  }>,
  serverConfigs: ReadonlyMap<EnvironmentId, Pick<ServerConfig, "scratchWorkspaceRoot">>,
): EnvironmentId | null {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const remembered = AsyncResult.isSuccess(preferences)
    ? preferences.value.forkScratchEnvironmentId
    : undefined;
  const environment = environments.find((entry) => entry.environmentId === remembered);
  return environment &&
    availableScratchWorkspaceRoot(
      environment.connectionState,
      serverConfigs.get(environment.environmentId),
    ) !== null
    ? environment.environmentId
    : selected;
}
