import { useFocusEffect } from "@react-navigation/native";
import { isScratchProject } from "@t3tools/client-runtime/state/projects";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useCallback } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { useEnvironmentServerConfig } from "../../state/entities";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";

export function useRememberNewThreadProject(project: EnvironmentProject | null) {
  const serverConfig = useEnvironmentServerConfig(project?.environmentId ?? null);
  const environmentId = project?.environmentId;
  const projectId = project?.id;
  const remember =
    project !== null &&
    serverConfig !== null &&
    !isScratchProject(project, serverConfig.scratchWorkspaceRoot);

  useFocusEffect(
    useCallback(() => {
      if (!remember || !environmentId || !projectId) return;
      const preferences = appAtomRegistry.get(mobilePreferencesAtom);
      if (!AsyncResult.isSuccess(preferences)) return;
      const last = preferences.value.lastNewThreadProjectRef;
      if (last?.environmentId === environmentId && last.projectId === projectId) return;
      void runAtomCommand(appAtomRegistry, saveMobilePreferences, {
        lastNewThreadProjectRef: { environmentId, projectId },
      });
    }, [environmentId, projectId, remember]),
  );
}
