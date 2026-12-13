import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { derivePhysicalProjectKey } from "@t3tools/client-runtime/state/project-grouping";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  DEFAULT_BROWSER_PROFILE_ID,
  repositoryGroupingKeyOf,
  resolveBrowserProfiles,
  type BrowserProfile,
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@t3tools/contracts";

export type BrowserProfileProject = Pick<
  EnvironmentProject,
  "environmentId" | "workspaceRoot" | "repositoryIdentity"
>;

/**
 * One choice covers every checkout of a repository, on every environment, so worktrees and
 * remote clones follow it. A folder without a repository identity is keyed by its own path.
 */
export function projectBrowserProfileKey(project: BrowserProfileProject): string {
  return project.repositoryIdentity
    ? `repository:${repositoryGroupingKeyOf(project.repositoryIdentity)}`
    : `checkout:${derivePhysicalProjectKey(project)}`;
}

export interface BrowserProfileSettings {
  readonly browserProfiles: ReadonlyArray<BrowserProfile>;
  readonly browserDefaultProfileId: string;
  readonly browserProjectProfileIds: Readonly<Record<string, string>>;
}

const openableProfileId = (profiles: ReadonlyArray<BrowserProfile>, id: string | undefined) =>
  id === undefined
    ? undefined
    : profiles.find((profile) => profile.id === id && profile.kind !== "incognito")?.id;

/** The profile a tab opens in when nothing names one: the project's, then the global default. */
export function resolveDefaultBrowserProfileId(
  settings: BrowserProfileSettings,
  project: BrowserProfileProject | null,
  profiles: ReadonlyArray<BrowserProfile> = resolveBrowserProfiles(settings.browserProfiles),
): string {
  return (
    (project
      ? openableProfileId(
          profiles,
          settings.browserProjectProfileIds[projectBrowserProfileKey(project)],
        )
      : undefined) ??
    openableProfileId(profiles, settings.browserDefaultProfileId) ??
    DEFAULT_BROWSER_PROFILE_ID
  );
}

/** Projects on one environment whose own profile replaces the default for tabs agents open there. */
export function projectProfileIdsForEnvironment(
  settings: BrowserProfileSettings,
  environmentId: EnvironmentId,
  projects: ReadonlyArray<BrowserProfileProject & Pick<EnvironmentProject, "id">>,
): Record<ProjectId, string> {
  const profiles = resolveBrowserProfiles(settings.browserProfiles);
  const result: Record<ProjectId, string> = {};
  for (const project of projects) {
    if (project.environmentId !== environmentId) continue;
    const profileId = openableProfileId(
      profiles,
      settings.browserProjectProfileIds[projectBrowserProfileKey(project)],
    );
    if (profileId !== undefined) result[project.id] = profileId;
  }
  return result;
}

interface ThreadProjectSources<Project> {
  readonly readThreadShell: (
    ref: ScopedThreadRef,
  ) => { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null;
  readonly readDraftThread: (
    ref: ScopedThreadRef,
  ) => { readonly environmentId: EnvironmentId; readonly projectId: ProjectId } | null;
  readonly readProject: (ref: ScopedProjectRef) => Project | null;
}

/** A draft has no thread shell until its first message, but already belongs to a project. */
export function threadProject<Project>(
  threadRef: ScopedThreadRef | undefined,
  sources: ThreadProjectSources<Project>,
): Project | null {
  const owner = threadRef
    ? (sources.readThreadShell(threadRef) ?? sources.readDraftThread(threadRef))
    : null;
  return owner ? sources.readProject(scopeProjectRef(owner.environmentId, owner.projectId)) : null;
}
