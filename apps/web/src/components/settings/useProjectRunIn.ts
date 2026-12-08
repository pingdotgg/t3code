import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type ProjectId,
  type ProjectSettingsOverrides,
  type ServerSettings,
} from "@t3tools/contracts";
import { useMessages } from "gt-react";

import { useT3ProjectFileState } from "../../hooks/useT3ProjectFileScripts";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import {
  resolveProjectRunIn,
  runInPresentation,
  type RunInDetect,
  type RunInPresentation,
} from "./ProjectRuntimesSettings.logic";

export function useProjectRuntimeSettingsSupported(environmentId: EnvironmentId): boolean {
  return useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.projectRuntimeSettings === true,
  );
}

/** The project's whole override entry, with `runIn` changed; `null` when nothing is left. */
function buildRunInOverridePatch(
  settings: Pick<ServerSettings, "projectSettingsOverrides">,
  projectId: ProjectId,
  value: string | null,
): Record<ProjectId, ProjectSettingsOverrides | null> {
  const { runIn: _omit, ...rest } = settings.projectSettingsOverrides[projectId] ?? {};
  const next: ProjectSettingsOverrides = value === null ? rest : { ...rest, runIn: value };
  return { [projectId]: Object.keys(next).length === 0 ? null : next };
}

export function useProjectRunIn(input: {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly workspaceRoot: string | null;
  readonly environmentLabel: string;
}) {
  const { environmentId, projectId, workspaceRoot, environmentLabel } = input;
  const messages = useMessages();
  const settings = useEnvironmentSettings(environmentId);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const canEdit = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const supported = useProjectRuntimeSettingsSupported(environmentId);
  const detectQuery = useEnvironmentQuery(
    supported
      ? serverEnvironment.detectProjectRuntime({ environmentId, input: { projectId } })
      : null,
    messages,
  );

  const projectFile = useT3ProjectFileState(environmentId, workspaceRoot);
  const { value, inheritedValue, source } = resolveProjectRunIn(
    settings,
    projectId,
    projectFile.file,
  );
  // Until t3.json loads, the inherited value is not known, so a pick always sets the override.
  const clearsOverride = (next: string) =>
    projectFile.status !== "loading" && next === inheritedValue;
  const detect: RunInDetect =
    detectQuery.data !== null
      ? detectQuery.data
      : detectQuery.isPending || !supported
        ? { _tag: "Pending" }
        : { _tag: "Failed" };
  const presentation: RunInPresentation = runInPresentation(
    { value, runtimes: settings.runtimes, detect, environmentLabel },
    messages,
  );

  return {
    value,
    source,
    presentation,
    supported,
    canEdit,
    setRunIn: (next: string) =>
      updateSettings({
        projectSettingsOverrides: buildRunInOverridePatch(
          settings,
          projectId,
          clearsOverride(next) ? null : next,
        ),
      }),
  };
}
