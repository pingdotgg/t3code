import { scopedProjectKey, scopeProjectRef } from "../environment/scoped.ts";
import {
  repositoryGroupingDisplayNameOf,
  repositoryGroupingKeyOf,
  type EnvironmentId,
  type ScopedProjectRef,
  type SidebarProjectGroupingMode,
} from "@t3tools/contracts";
import type { ClientSettings } from "@t3tools/contracts/settings";
import { workspaceRelativeFilePath } from "@t3tools/shared/path";
import type { PathOwnershipRoot } from "@t3tools/shared/pathOwnership";

import type { EnvironmentProject } from "./models.ts";
import { normalizeProjectPathForComparison, preferredPathSeparator } from "./projects.ts";
import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

const SCRATCH_PROJECT_SCOPE_KEY = "\0no-project";

export interface ProjectGroupingSettings {
  readonly sidebarProjectGroupingMode: SidebarProjectGroupingMode;
  readonly sidebarProjectGroupingOverrides: Record<string, SidebarProjectGroupingMode>;
  /** Physical checkout key -> the group key it joins. Mobile leaves it out. */
  readonly sidebarProjectCheckoutLinks?: Record<string, string>;
}

export type ProjectGroupingMode = SidebarProjectGroupingMode;

export function selectProjectGroupingSettings(settings: ClientSettings): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode: settings.sidebarProjectGroupingMode,
    sidebarProjectGroupingOverrides: settings.sidebarProjectGroupingOverrides,
    sidebarProjectCheckoutLinks: settings.sidebarProjectCheckoutLinks,
  };
}

function uniqueNonEmptyValues(values: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
}

function deriveRepositoryRelativeProjectPath(
  project: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
): string | null {
  const rootPath = project.repositoryIdentity?.rootPath?.trim();
  if (!rootPath) {
    return null;
  }

  const normalizedProjectPath = normalizeProjectPathForComparison(project.workspaceRoot);
  const normalizedRootPath = normalizeProjectPathForComparison(rootPath);
  if (normalizedProjectPath.length === 0 || normalizedRootPath.length === 0) {
    return null;
  }

  if (normalizedProjectPath === normalizedRootPath) {
    return "";
  }

  const separator = preferredPathSeparator(normalizedRootPath);
  // A volume root such as `/` or `d:\` already ends with its separator.
  const rootPrefix = normalizedRootPath.endsWith(separator)
    ? normalizedRootPath
    : `${normalizedRootPath}${separator}`;
  if (!normalizedProjectPath.startsWith(rootPrefix)) {
    return null;
  }

  const relativePath = normalizedProjectPath.slice(rootPrefix.length);
  return separator === "\\" ? relativePath.replaceAll("\\", "/") : relativePath;
}

/** The project's workspace root is its repository's git top-level, not a sub-folder. */
export function isRepositoryRootProject(
  project: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
): boolean {
  return deriveRepositoryRelativeProjectPath(project) === "";
}

/** A group's default checkout for new threads: its repository root, else its first member. */
export function selectGroupDefaultProject<
  TProject extends Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
>(projects: ReadonlyArray<TProject>): TProject | undefined {
  return projects.find(isRepositoryRootProject) ?? projects[0];
}

/**
 * The members a group's icon falls back to, in order, when its representative has no icon.
 * A repository root often has none while a project nested in it does.
 */
export function groupIconFallbacks<
  TProject extends Pick<EnvironmentProject, "environmentId" | "id">,
>(members: ReadonlyArray<TProject>, representative: Pick<TProject, "environmentId" | "id">) {
  return members.filter(
    (member) =>
      member.environmentId !== representative.environmentId || member.id !== representative.id,
  );
}

/**
 * The members whose icons a checkout's rows fall back to, in the order its group's own row tries
 * them: the representative first, then the rest, never the checkout itself.
 */
export function memberIconFallbacks<
  TProject extends Pick<EnvironmentProject, "environmentId" | "id">,
>(
  members: ReadonlyArray<TProject>,
  representative: Pick<TProject, "environmentId" | "id">,
  member: Pick<TProject, "environmentId" | "id">,
) {
  const others = groupIconFallbacks(members, member);
  const first = others.find(
    (candidate) =>
      candidate.environmentId === representative.environmentId &&
      candidate.id === representative.id,
  );
  return first ? [first, ...others.filter((candidate) => candidate !== first)] : others;
}

export function derivePhysicalProjectKeyFromPath(environmentId: string, cwd: string): string {
  return `${environmentId}:${normalizeProjectPathForComparison(cwd)}`;
}

export function derivePhysicalProjectKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
): string {
  return derivePhysicalProjectKeyFromPath(project.environmentId, project.workspaceRoot);
}

function deriveProjectGroupingOverrideKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
): string {
  return derivePhysicalProjectKey(project);
}

export function getProjectOrderKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
): string {
  return derivePhysicalProjectKey(project);
}

function resolveProjectGroupingMode(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot">,
  settings: ProjectGroupingSettings,
): SidebarProjectGroupingMode {
  return (
    settings.sidebarProjectGroupingOverrides?.[deriveProjectGroupingOverrideKey(project)] ??
    settings.sidebarProjectGroupingMode
  );
}

function linkedGroupKey(
  project: Pick<EnvironmentProject, "environmentId" | "workspaceRoot" | "isScratch">,
  settings: ProjectGroupingSettings,
): string | null {
  if (project.isScratch) return null;
  return settings.sidebarProjectCheckoutLinks?.[derivePhysicalProjectKey(project)] ?? null;
}

function deriveRepositoryScopedKey(
  project: Pick<EnvironmentProject, "workspaceRoot" | "repositoryIdentity">,
  groupingMode: SidebarProjectGroupingMode,
): string | null {
  const canonicalKey = project.repositoryIdentity
    ? repositoryGroupingKeyOf(project.repositoryIdentity)
    : null;
  // A NUL reserves the scratch key namespace outside valid repository identities.
  if (!canonicalKey || canonicalKey.includes("\0")) {
    return null;
  }

  if (groupingMode === "repository") {
    return canonicalKey;
  }

  const relativeProjectPath = deriveRepositoryRelativeProjectPath(project);
  if (relativeProjectPath === null) {
    return canonicalKey;
  }

  return relativeProjectPath.length === 0
    ? canonicalKey
    : `${canonicalKey}::${relativeProjectPath}`;
}

function deriveLogicalProjectKey(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
  >,
  options?: {
    readonly groupingMode?: SidebarProjectGroupingMode;
    readonly groupScratchProjects?: boolean;
  },
): string {
  if (options?.groupScratchProjects && project.isScratch) return SCRATCH_PROJECT_SCOPE_KEY;
  const groupingMode = options?.groupingMode ?? "repository";
  if (groupingMode === "separate") {
    return derivePhysicalProjectKey(project);
  }

  return (
    deriveRepositoryScopedKey(project, groupingMode) ??
    derivePhysicalProjectKey(project) ??
    scopedProjectKey(scopeProjectRef(project.environmentId, project.id))
  );
}

export function deriveLogicalProjectKeyFromSettings(
  project: Pick<
    EnvironmentProject,
    "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
  >,
  settings: ProjectGroupingSettings,
  options?: { readonly groupScratchProjects?: boolean },
): string {
  return (
    linkedGroupKey(project, settings) ??
    deriveLogicalProjectKey(project, {
      groupingMode: resolveProjectGroupingMode(project, settings),
      groupScratchProjects: options?.groupScratchProjects ?? false,
    })
  );
}

/** The checkout a new thread in `project`'s group starts in on its environment: the group's root. */
export function resolveGroupDefaultProject<TProject extends EnvironmentProject>(
  project: TProject,
  projects: ReadonlyArray<TProject>,
  settings: ProjectGroupingSettings,
): TProject {
  const groupKey = deriveLogicalProjectKeyFromSettings(project, settings);
  return (
    projects.find(
      (candidate) =>
        candidate.environmentId === project.environmentId &&
        isRepositoryRootProject(candidate) &&
        deriveLogicalProjectKeyFromSettings(candidate, settings) === groupKey,
    ) ?? project
  );
}

export function resolveScratchProjectScopeKey(
  key: string | null,
  projects: ReadonlyArray<
    Pick<
      EnvironmentProject,
      "environmentId" | "id" | "workspaceRoot" | "repositoryIdentity" | "isScratch"
    >
  >,
  settings: ProjectGroupingSettings = {
    sidebarProjectGroupingMode: "repository",
    sidebarProjectGroupingOverrides: {},
  },
): string | null {
  if (key === null || key === SCRATCH_PROJECT_SCOPE_KEY) return key;
  if (
    projects.some(
      (project) =>
        deriveLogicalProjectKeyFromSettings(project, settings, { groupScratchProjects: true }) ===
        key,
    )
  ) {
    return key;
  }
  return projects.some((project) => {
    if (!project.isScratch) return false;
    const mode = resolveProjectGroupingMode(project, settings);
    return (
      derivePhysicalProjectKey(project) === key ||
      (mode !== "separate" && deriveRepositoryScopedKey(project, mode) === key)
    );
  })
    ? SCRATCH_PROJECT_SCOPE_KEY
    : key;
}

/**
 * The key a checkout on another machine stores to join this group, or null when the group can't be
 * linked. Only a folder without a repository keeps one key under every grouping rule (its own
 * path); repository groups already join across machines by their remote.
 */
export function checkoutLinkTargetKey(
  groupKey: string,
  projects: ReadonlyArray<
    Pick<EnvironmentProject, "environmentId" | "workspaceRoot" | "repositoryIdentity" | "isScratch">
  >,
): string | null {
  // Every registration at that path counts: grouping can borrow an older one's repository.
  const anchors = projects.filter((project) => derivePhysicalProjectKey(project) === groupKey);
  return anchors.length > 0 &&
    anchors.every((anchor) => !anchor.isScratch && !anchor.repositoryIdentity)
    ? groupKey
    : null;
}

// Only the folder's own name: a synced drive's root differs by machine ("My Drive", "Google Drive").
function pathTail(path: string): string | null {
  const segments = path.split(/[/\\]+/).filter((segment) => segment.length > 0);
  const name = segments.at(-1);
  // A drive root such as `C:` names no folder.
  if (name === undefined || (segments.length === 1 && /^[a-z]:$/i.test(name))) return null;
  return name.toLowerCase();
}

/**
 * Checkouts on machines outside a group whose folder has the same name as one of its members, such
 * as the same synced folder on two computers. They are offered as links, never joined automatically.
 */
export function suggestCheckoutLinks<TProject extends EnvironmentProject>(input: {
  readonly members: ReadonlyArray<TProject>;
  readonly projects: ReadonlyArray<TProject>;
}): TProject[] {
  const memberEnvironments = new Set(input.members.map((member) => member.environmentId));
  const tails = new Set(input.members.flatMap((member) => pathTail(member.workspaceRoot) ?? []));
  const seen = new Set<string>();
  return input.projects.filter((project) => {
    if (project.isScratch || project.archivedAt != null) return false;
    if (memberEnvironments.has(project.environmentId)) return false;
    const tail = pathTail(project.workspaceRoot);
    if (tail === null || !tails.has(tail)) return false;
    const key = derivePhysicalProjectKey(project);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Every folder of `project`'s group on every machine: each checkout, its tracked folders and the
 * thread's worktree. Chat uses them to tell which machine a path in a reply belongs to.
 */
export function projectPathOwnershipRoots(input: {
  readonly project: EnvironmentProject;
  readonly projects: ReadonlyArray<EnvironmentProject>;
  readonly settings: ProjectGroupingSettings;
  readonly worktreePath: string | null;
}): PathOwnershipRoot<EnvironmentId>[] {
  // The sidebar's own grouping, so duplicate registrations resolve to the same group.
  const group = buildProjectGroups({ projects: input.projects, settings: input.settings }).find(
    (candidate) =>
      candidate.memberProjectRefs.some(
        (ref) =>
          ref.environmentId === input.project.environmentId && ref.projectId === input.project.id,
      ),
  );
  const members = group?.members.map((member) => member.project) ?? [input.project];
  const roots: PathOwnershipRoot<EnvironmentId>[] = [];
  const seen = new Set<string>();
  const add = (environmentId: EnvironmentId, root: string, isCheckout: boolean) => {
    const key = derivePhysicalProjectKeyFromPath(environmentId, root);
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ environmentId, root, isCheckout });
  };
  // A member nested in another on its machine (a repository's subfolder project) is part of that
  // copy, so paths map through the outer folder and keep the subfolder in the relative path.
  // A nested folder that is its own repository's root is an independent checkout.
  const isOwnRepositoryRoot = (member: EnvironmentProject) => {
    const key = derivePhysicalProjectKey(member);
    // Grouping can take an older registration's repository, so its root counts too.
    return input.projects.some(
      (project) => derivePhysicalProjectKey(project) === key && isRepositoryRootProject(project),
    );
  };
  const isNested = (member: EnvironmentProject) =>
    !isOwnRepositoryRoot(member) &&
    members.some((outer) => {
      if (outer === member || outer.environmentId !== member.environmentId) return false;
      const relative = workspaceRelativeFilePath(member.workspaceRoot, outer.workspaceRoot);
      return relative !== null && relative !== ".";
    });
  for (const member of members) {
    add(member.environmentId, member.workspaceRoot, !isNested(member));
  }
  for (const member of members) {
    for (const folder of member.trackedFolders ?? []) add(member.environmentId, folder.path, false);
  }
  if (input.worktreePath !== null) add(input.project.environmentId, input.worktreePath, false);
  return roots;
}

function isSubfolderOfRepositoryGroup(
  groupKey: string,
  member: Pick<EnvironmentProject, "repositoryIdentity" | "workspaceRoot">,
): boolean {
  return (
    member.repositoryIdentity != null &&
    groupKey === repositoryGroupingKeyOf(member.repositoryIdentity) &&
    Boolean(deriveRepositoryRelativeProjectPath(member))
  );
}

function singleGroupRenameTitle(
  groupKey: string,
  members: ReadonlyArray<
    Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot">
  >,
): string | null {
  // A rename reaches only the checkouts that exist at that moment; one added later, on any
  // environment, still has its folder title. A renamed subfolder doesn't name the repository.
  const renamedTitles = uniqueNonEmptyValues(
    members
      .filter(
        (member) =>
          member.hasCustomTitle === true && !isSubfolderOfRepositoryGroup(groupKey, member),
      )
      .map((member) => member.title),
  );
  return renamedTitles.length === 1 ? renamedTitles[0]! : null;
}

export function deriveProjectGroupLabel(input: {
  readonly groupKey: string;
  readonly representative: Pick<EnvironmentProject, "title" | "repositoryIdentity">;
  readonly members: ReadonlyArray<
    Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot">
  >;
}): string {
  const renamedTitle = singleGroupRenameTitle(input.groupKey, input.members);
  if (renamedTitle !== null) {
    return renamedTitle;
  }
  const sharedTitles = uniqueNonEmptyValues(input.members.map((member) => member.title));
  const sharedDisplayNames = uniqueNonEmptyValues(
    input.members.map((member) =>
      member.repositoryIdentity ? repositoryGroupingDisplayNameOf(member.repositoryIdentity) : null,
    ),
  );
  const sharedRepositoryNames = uniqueNonEmptyValues(
    input.members.map((member) => member.repositoryIdentity?.name),
  );
  const sharedTitle = sharedTitles[0];
  if (
    sharedTitles.length === 1 &&
    sharedTitle !== undefined &&
    (input.members.some((member) => member.hasCustomTitle === true) ||
      (!sharedDisplayNames.includes(sharedTitle) && !sharedRepositoryNames.includes(sharedTitle)))
  ) {
    return sharedTitle;
  }
  if (sharedDisplayNames.length === 1) {
    return sharedDisplayNames[0]!;
  }

  if (sharedRepositoryNames.length === 1) {
    return sharedRepositoryNames[0]!;
  }

  // A whole-repository group is named for the repository, not one member's folder:
  // clones can disagree on its casing. A subfolder group keeps its own title.
  const representativeIdentity = input.representative.repositoryIdentity;
  if (
    representativeIdentity &&
    input.groupKey === repositoryGroupingKeyOf(representativeIdentity)
  ) {
    return (
      repositoryGroupingDisplayNameOf(representativeIdentity) ??
      representativeIdentity.name ??
      input.representative.title
    );
  }
  return input.representative.title;
}

export interface ProjectGroupMember<TProject extends EnvironmentProject = EnvironmentProject> {
  readonly physicalProjectKey: string;
  readonly project: TProject;
}

export interface ProjectGroup<TProject extends EnvironmentProject = EnvironmentProject> {
  readonly key: string;
  readonly label: string;
  readonly representative: TProject;
  readonly members: ReadonlyArray<ProjectGroupMember<TProject>>;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
  /** Clients write every member together. When members still disagree, the project stays visible. */
  readonly pinned: boolean;
  readonly archived: boolean;
}

/** The groups a project picker offers: archived groups left out, pinned ones first. */
export function pickableProjectGroups<
  TGroup extends { readonly pinned: boolean; readonly archived: boolean },
>(groups: ReadonlyArray<TGroup>): TGroup[] {
  const open = groups.filter((group) => !group.archived);
  return [...open.filter((group) => group.pinned), ...open.filter((group) => !group.pinned)];
}

export function isPickableProjectMember(member: Pick<EnvironmentProject, "archivedAt">): boolean {
  return member.archivedAt == null;
}

function projectFreshnessTime(project: EnvironmentProject): number {
  const updatedAtTime = Date.parse(project.updatedAt);
  if (Number.isFinite(updatedAtTime)) {
    return updatedAtTime;
  }
  const createdAtTime = Date.parse(project.createdAt);
  return Number.isFinite(createdAtTime) ? createdAtTime : 0;
}

function shouldReplacePhysicalProjectWinner<TProject extends EnvironmentProject>(
  existing: TProject,
  candidate: TProject,
): boolean {
  const freshnessDelta = projectFreshnessTime(candidate) - projectFreshnessTime(existing);
  return freshnessDelta > 0 || (freshnessDelta === 0 && candidate.id > existing.id);
}

function selectProjectIdentitySource<TProject extends EnvironmentProject>(
  projects: ReadonlyArray<TProject>,
  winner: TProject,
): TProject {
  if (winner.repositoryIdentity !== null) {
    return winner;
  }

  let freshestIdentifiedProject: TProject | null = null;
  for (const project of projects) {
    if (project.repositoryIdentity === null) {
      continue;
    }
    if (
      freshestIdentifiedProject === null ||
      shouldReplacePhysicalProjectWinner(freshestIdentifiedProject, project)
    ) {
      freshestIdentifiedProject = project;
    }
  }
  return freshestIdentifiedProject ?? winner;
}

interface ResolvedPhysicalProject<TProject extends EnvironmentProject> {
  readonly physicalProjectKey: string;
  readonly winner: TProject;
  readonly identitySource: TProject;
  readonly logicalKey: string;
}

function resolvePhysicalProjects<TProject extends EnvironmentProject>(
  projects: ReadonlyArray<TProject>,
  settings: ProjectGroupingSettings,
  groupScratchProjects = false,
): Map<string, ResolvedPhysicalProject<TProject>> {
  const projectsByPhysicalKey = new Map<string, TProject[]>();
  for (const project of projects) {
    const physicalProjectKey = derivePhysicalProjectKey(project);
    const existing = projectsByPhysicalKey.get(physicalProjectKey);
    if (existing) {
      existing.push(project);
    } else {
      projectsByPhysicalKey.set(physicalProjectKey, [project]);
    }
  }

  const resolved = new Map<string, ResolvedPhysicalProject<TProject>>();
  for (const [physicalProjectKey, physicalProjects] of projectsByPhysicalKey) {
    const winner = physicalProjects.reduce((current, candidate) =>
      shouldReplacePhysicalProjectWinner(current, candidate) ? candidate : current,
    );
    const identitySource = selectProjectIdentitySource(physicalProjects, winner);
    const logicalKey =
      linkedGroupKey(winner, settings) ??
      deriveLogicalProjectKey(identitySource, {
        groupingMode: resolveProjectGroupingMode(winner, settings),
        groupScratchProjects,
      });
    resolved.set(physicalProjectKey, { physicalProjectKey, winner, identitySource, logicalKey });
  }
  return resolved;
}

function memberWithResolvedIdentity<TProject extends EnvironmentProject>(
  entry: ResolvedPhysicalProject<TProject>,
): Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot"> {
  return {
    title: entry.winner.title,
    hasCustomTitle: entry.winner.hasCustomTitle,
    repositoryIdentity: entry.identitySource.repositoryIdentity,
    workspaceRoot: entry.winner.workspaceRoot,
  };
}

export function buildProjectGroups<TProject extends EnvironmentProject>(
  input: {
    readonly projects: ReadonlyArray<TProject>;
    readonly settings: ProjectGroupingSettings;
    readonly preferredEnvironmentId?: EnvironmentId | null;
    readonly groupScratchProjects?: boolean;
  },
  resolve: M = mFallback,
): ReadonlyArray<ProjectGroup<TProject>> {
  const resolvedPhysicalProjects = resolvePhysicalProjects(
    input.projects,
    input.settings,
    input.groupScratchProjects ?? false,
  );
  const groupedMembers = new Map<string, ResolvedPhysicalProject<TProject>[]>();
  for (const entry of resolvedPhysicalProjects.values()) {
    const existing = groupedMembers.get(entry.logicalKey);
    if (existing) {
      existing.push(entry);
    } else {
      groupedMembers.set(entry.logicalKey, [entry]);
    }
  }

  const projectRefsByLogicalKey = new Map<string, ScopedProjectRef[]>();
  const seenProjectRefs = new Set<string>();
  for (const project of input.projects) {
    const physicalProjectKey = derivePhysicalProjectKey(project);
    const logicalKey =
      resolvedPhysicalProjects.get(physicalProjectKey)?.logicalKey ??
      deriveLogicalProjectKeyFromSettings(project, input.settings, {
        groupScratchProjects: input.groupScratchProjects ?? false,
      });
    const projectRefKey = scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
    if (seenProjectRefs.has(projectRefKey)) continue;
    seenProjectRefs.add(projectRefKey);
    const projectRef = scopeProjectRef(project.environmentId, project.id);
    const existing = projectRefsByLogicalKey.get(logicalKey);
    if (existing) {
      existing.push(projectRef);
    } else {
      projectRefsByLogicalKey.set(logicalKey, [projectRef]);
    }
  }

  const preferredEnvironmentId = input.preferredEnvironmentId ?? null;
  return Array.from(groupedMembers, ([key, entries]) => {
    const members: ProjectGroupMember<TProject>[] = entries.map(
      ({ physicalProjectKey, winner }) => ({
        physicalProjectKey,
        project: winner,
      }),
    );
    const projects = entries.map((entry) => entry.winner);
    const representative =
      (preferredEnvironmentId
        ? selectGroupDefaultProject(
            projects.filter((project) => project.environmentId === preferredEnvironmentId),
          )
        : undefined) ?? selectGroupDefaultProject(projects)!;
    return {
      key,
      label:
        input.groupScratchProjects && representative.isScratch
          ? resolve(msg("No project"))
          : members.length > 1
            ? deriveProjectGroupLabel({
                groupKey: key,
                representative,
                members: entries.map(memberWithResolvedIdentity),
              })
            : representative.title,
      representative,
      members,
      memberProjectRefs: projectRefsByLogicalKey.get(key) ?? [],
      pinned: members.some((member) => member.project.pinnedAt != null),
      archived: !members.some(({ project }) => isPickableProjectMember(project)),
    };
  });
}

export function sortProjectsByGroupOrder<
  TProject extends { readonly id: string; readonly environmentId: string },
>(
  projects: ReadonlyArray<TProject>,
  groups: ReadonlyArray<{
    readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
    readonly pinned: boolean;
    readonly archived: boolean;
  }>,
): TProject[] {
  const rankByProject = new Map<string, number>();
  pickableProjectGroups(groups).forEach((group, rank) => {
    for (const ref of group.memberProjectRefs) {
      const key = `${ref.environmentId}\0${ref.projectId}`;
      if (!rankByProject.has(key)) rankByProject.set(key, rank);
    }
  });
  const rankOf = (project: TProject) =>
    rankByProject.get(`${project.environmentId}\0${project.id}`) ?? groups.length;
  return [...projects].sort((left, right) => rankOf(left) - rankOf(right));
}

export function resolveProjectDisplayTitle(
  project: EnvironmentProject,
  projects: ReadonlyArray<EnvironmentProject>,
  settings: ProjectGroupingSettings,
): string {
  if (project.hasCustomTitle === true || project.isScratch || projects.length <= 1) {
    return project.title;
  }
  const resolved = resolvePhysicalProjects(projects, settings);
  const target = resolved.get(derivePhysicalProjectKey(project));
  if (!target || isSubfolderOfRepositoryGroup(target.logicalKey, target.identitySource)) {
    return project.title;
  }
  const groupMembers: Array<
    Pick<EnvironmentProject, "title" | "hasCustomTitle" | "repositoryIdentity" | "workspaceRoot">
  > = [];
  for (const entry of resolved.values()) {
    if (entry.logicalKey !== target.logicalKey) continue;
    groupMembers.push(memberWithResolvedIdentity(entry));
  }
  if (groupMembers.length <= 1) {
    return project.title;
  }
  return singleGroupRenameTitle(target.logicalKey, groupMembers) ?? project.title;
}
