import { resolveFilesystemReadAccess } from "@t2code/client-runtime/state/filesystem";
import { isScratchProject } from "@t2code/client-runtime/state/projects";
import type { EnvironmentProject } from "@t2code/client-runtime/state/shell";
import type { ProjectReadFileResult } from "@t2code/contracts/project";
import { DEFAULT_SERVER_SETTINGS } from "@t2code/contracts/settings";
import { T2_PROJECT_FILE_NAME } from "@t2code/contracts/t2ProjectFile";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@t2code/shared/projectSettings";
import { parseT2ProjectFile } from "@t2code/shared/t2ProjectFile";

import { useMessages } from "gt-react-native";

import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentConnection } from "../../state/presentation";
import { useProjectHasThreads } from "../../state/project-has-threads";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession } from "../../state/session";

/**
 * A project's new-task defaults: server settings merged with its t2.json. The
 * new-task flow and the home pending-drafts list both read the default
 * workspace mode here, so a draft that never picked one shows what it sends.
 * Every read is a shared per-environment or per-project atom.
 */
export function useNewTaskProjectDefaults(project: EnvironmentProject | null) {
  const m = useMessages();
  const serverConfig = useEnvironmentServerConfig(project?.environmentId ?? null);
  const isScratch =
    project !== null && isScratchProject(project, serverConfig?.scratchWorkspaceRoot);
  const hasWorkspace = project !== null && project.workspaceRoot !== "";
  const fileAccessSession = useEnvironmentQuery(
    hasWorkspace ? environmentSession.sessionStateAtom(project.environmentId) : null,
  );
  const fileEnvironment = useEnvironmentConnection(project?.environmentId ?? null);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.connection,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    m,
  );
  const fileAccessPending = hasWorkspace && fileAccess.isPending;
  const t2ProjectFileQuery = useEnvironmentQuery(
    fileAccess.canReadFiles && hasWorkspace
      ? projectEnvironment.readFile({
          environmentId: project.environmentId,
          input: {
            cwd: project.workspaceRoot,
            relativePath: T2_PROJECT_FILE_NAME,
            allowMissing: true,
          },
        })
      : null,
  );
  const t2ProjectFileData = t2ProjectFileQuery.data as ProjectReadFileResult | null;
  const t2ProjectFile =
    t2ProjectFileData === null || t2ProjectFileData.exists === false || t2ProjectFileData.truncated
      ? null
      : parseT2ProjectFile(t2ProjectFileData.contents);
  const projectSettings = resolveProjectSettings(
    serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
    t2ProjectFile,
  );
  const projectHasThreads = useProjectHasThreads(project);
  const defaultWorkspaceMode = isScratch
    ? "local"
    : resolveNewThreadEnvMode({
        projectSettings,
        workspaceRoot: project?.workspaceRoot ?? null,
        newProjectsRoot: serverConfig?.newProjectsRoot,
        projectHasThreads,
      });
  // While t2.json loads, the environment default is provisional; t2.json may replace it.
  const defaultWorkspaceModeSettled =
    projectSettings.sources.defaultThreadEnvMode !== "environment" ||
    (!t2ProjectFileQuery.isPending && !fileAccessPending);
  const retryFailedProjectFile = () => {
    if (t2ProjectFileQuery.error !== null && !t2ProjectFileQuery.isPending) {
      t2ProjectFileQuery.refresh();
    }
  };
  return {
    serverConfig,
    isScratch,
    projectSettings,
    defaultWorkspaceMode,
    defaultWorkspaceModeSettled,
    retryFailedProjectFile,
  };
}
