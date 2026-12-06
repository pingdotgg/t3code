import { resolveFilesystemReadAccess } from "@l3tools/client-runtime/state/filesystem";
import { isScratchProject } from "@l3tools/client-runtime/state/projects";
import type { EnvironmentProject } from "@l3tools/client-runtime/state/shell";
import { DEFAULT_SERVER_SETTINGS } from "@l3tools/contracts";
import { resolveNewThreadEnvMode, resolveProjectSettings } from "@l3tools/shared/projectSettings";
import { parseL3ProjectFile, PROJECT_FILE_READ_NAMES } from "@l3tools/shared/l3ProjectFile";

import { m } from "../../i18n/messages";
import { useEnvironmentServerConfig } from "../../state/entities";
import { useEnvironmentPresentation } from "../../state/presentation";
import { useProjectHasThreads } from "../../state/project-has-threads";
import { projectEnvironment } from "../../state/projects";
import { useEnvironmentQuery } from "../../state/query";
import { environmentSession } from "../../state/session";

/**
 * A project's new-task defaults: server settings merged with its l3.json. The
 * new-task flow and the home pending-drafts list both read the default
 * workspace mode here, so a draft that never picked one shows what it sends.
 * Every read is a shared per-environment or per-project atom.
 */
export function useNewTaskProjectDefaults(project: EnvironmentProject | null) {
  const serverConfig = useEnvironmentServerConfig(project?.environmentId ?? null);
  const isScratch =
    project !== null && isScratchProject(project, serverConfig?.scratchWorkspaceRoot);
  const hasWorkspace = project !== null && project.workspaceRoot !== "";
  const fileAccessSession = useEnvironmentQuery(
    hasWorkspace ? environmentSession.sessionStateAtom(project.environmentId) : null,
  );
  const fileEnvironment = useEnvironmentPresentation(project?.environmentId ?? null);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    m,
  );
  const fileAccessPending = hasWorkspace && fileAccess.isPending;
  const [primaryName, legacyName] = PROJECT_FILE_READ_NAMES;
  const projectFileQuery = (relativePath: (typeof PROJECT_FILE_READ_NAMES)[number]) =>
    fileAccess.canReadFiles && hasWorkspace
      ? projectEnvironment.readFile({
          environmentId: project.environmentId,
          input: { cwd: project.workspaceRoot, relativePath, allowMissing: true },
        })
      : null;
  const primary = useEnvironmentQuery(projectFileQuery(primaryName));
  const useLegacy = primary.data?.exists === false;
  const legacy = useEnvironmentQuery(useLegacy ? projectFileQuery(legacyName) : null);
  const l3ProjectFileQuery = useLegacy ? legacy : primary;
  const l3ProjectFileData = l3ProjectFileQuery.data;
  const l3ProjectFile =
    l3ProjectFileData === null || l3ProjectFileData.exists === false || l3ProjectFileData.truncated
      ? null
      : parseL3ProjectFile(l3ProjectFileData.contents);
  const projectSettings = resolveProjectSettings(
    serverConfig?.settings ?? DEFAULT_SERVER_SETTINGS,
    project?.id ?? null,
    project,
    l3ProjectFile,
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
  // The environment default is provisional until the project-file lookup settles.
  const defaultWorkspaceModeSettled =
    projectSettings.sources.defaultThreadEnvMode !== "environment" ||
    (!primary.isPending && !legacy.isPending && !fileAccessPending);
  return {
    serverConfig,
    isScratch,
    projectSettings,
    defaultWorkspaceMode,
    defaultWorkspaceModeSettled,
  };
}
