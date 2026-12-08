import { useAtomValue } from "@effect/atom-react";
import type {
  EnvironmentId,
  ProjectRuntimeConfig,
  RuntimeProjectState,
  ScopedProjectRef,
} from "@t3tools/contracts";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { environmentRuntimeStatesAtom } from "../../state/runtimeStates";

export const NO_ENVIRONMENT = "" as EnvironmentId;

export interface ProjectRuntimeView {
  readonly runtimeId: string;
  readonly displayName: string;
  readonly state: RuntimeProjectState["state"];
  readonly source: RuntimeProjectState["source"];
  readonly message: string | undefined;
  readonly pathCheck: RuntimeProjectState["pathCheck"];
  /** Undefined when settings no longer list the runtime the project is set to. */
  readonly config: ProjectRuntimeConfig | undefined;
}

/** Null for a host project: the server pushes a state only for projects that run in a runtime. */
export function useProjectRuntime(projectRef: ScopedProjectRef | null): ProjectRuntimeView | null {
  const environmentId = projectRef?.environmentId ?? NO_ENVIRONMENT;
  const projectId = projectRef?.projectId;
  const pushed = useAtomValue(environmentRuntimeStatesAtom, (states) =>
    states.get(environmentId)?.find((entry) => entry.projectId === projectId),
  );
  const runtimes = useEnvironmentSettings(environmentId, (settings) => settings.runtimes);
  if (pushed === undefined) return null;
  const byId: Readonly<Record<string, ProjectRuntimeConfig>> | undefined = runtimes;
  const config = byId?.[pushed.runtimeId];
  return {
    runtimeId: pushed.runtimeId,
    displayName: config?.displayName ?? pushed.runtimeId,
    state: pushed.state,
    source: pushed.source,
    message: pushed.message,
    pathCheck: pushed.pathCheck,
    config,
  };
}
