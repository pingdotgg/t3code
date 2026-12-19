import {
  deriveLogicalProjectKeyFromSettings,
  type ProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentId,
  ProjectIconColor,
  ProjectId,
  RepositoryIdentity,
  SidebarProjectSection,
  SidebarProjectSectionsConfig,
} from "@t3tools/contracts";

/** Maximum number of nesting levels allowed in the section tree (depths 0..15). */
export const SIDEBAR_PROJECT_SECTION_MAX_DEPTH = 16;

export type SidebarSectionStatusDot = "attention" | "failed" | "working" | "unread" | null;

export interface SidebarSectionAggregateStatus {
  /** Total projects in this section and all descendant sections. */
  readonly projectCount: number;
  /** Total hidden/active thread count across this section subtree. */
  readonly threadCount: number;
  /** Highest-priority status dot across this section subtree. */
  readonly dot: SidebarSectionStatusDot;
}

export interface SidebarSectionTreeNode<TProject> {
  readonly section: SidebarProjectSection;
  readonly depth: number;
  readonly parentId: string | null;
  readonly childSections: readonly SidebarSectionTreeNode<TProject>[];
  readonly directProjects: readonly TProject[];
  readonly expanded: boolean;
  readonly forcedExpandedBySearch: boolean;
  readonly aggregate: SidebarSectionAggregateStatus;
}

export interface SidebarSectionTreeResult<TProject> {
  readonly rootSections: readonly SidebarSectionTreeNode<TProject>[];
  readonly unsectionedProjects: readonly TProject[];
}

export type FlatSidebarSectionTreeRow<TProject> =
  | {
      readonly kind: "section";
      readonly node: SidebarSectionTreeNode<TProject>;
      readonly depth: number;
    }
  | {
      readonly kind: "project";
      readonly project: TProject;
      readonly sectionId: string | null;
      readonly depth: number;
    };

export interface SidebarSectionMoveTarget {
  readonly section: SidebarProjectSection;
  readonly depth: number;
}

const STATUS_DOT_PRIORITY: Readonly<Record<Exclude<SidebarSectionStatusDot, null>, number>> = {
  attention: 4,
  failed: 3,
  working: 2,
  unread: 1,
};

export function mergeSidebarSectionStatusDot(
  left: SidebarSectionStatusDot,
  right: SidebarSectionStatusDot,
): SidebarSectionStatusDot {
  if (left === null) return right;
  if (right === null) return left;
  return STATUS_DOT_PRIORITY[left] >= STATUS_DOT_PRIORITY[right] ? left : right;
}

function compareSections(left: SidebarProjectSection, right: SidebarProjectSection): number {
  return (
    left.order - right.order ||
    left.name.localeCompare(right.name) ||
    left.id.localeCompare(right.id)
  );
}

/**
 * Normalizes a section config into a cycle-free, depth-bounded forest (<= 16 levels)
 * and drops assignments pointing at missing sections.
 */
export function normalizeSidebarProjectSections(
  config: SidebarProjectSectionsConfig | undefined,
): SidebarProjectSectionsConfig {
  if (!config || config.sections.length === 0) {
    return { sections: [], projectSectionByKey: {} };
  }

  const deduped: SidebarProjectSection[] = [];
  const sectionById = new Map<string, SidebarProjectSection>();
  for (const raw of config.sections) {
    const id = raw.id.trim();
    const name = raw.name.trim();
    if (!id || !name || sectionById.has(id)) continue;
    const cleaned: SidebarProjectSection = {
      id,
      name,
      parentId: raw.parentId && raw.parentId.trim().length > 0 ? raw.parentId.trim() : null,
      order: Number.isFinite(raw.order) ? raw.order : 0,
      ...(raw.color !== undefined ? { color: raw.color } : {}),
      ...(raw.icon !== undefined ? { icon: raw.icon } : {}),
    };
    sectionById.set(id, cleaned);
    deduped.push(cleaned);
  }

  // Lift dangling parents and break any cycles deterministically.
  const resolvedParentById = new Map<string, string | null>();
  for (const section of deduped) {
    let parentId = section.parentId;
    if (parentId !== null && !sectionById.has(parentId)) {
      parentId = null;
    }
    if (parentId === section.id) {
      parentId = null;
    }
    resolvedParentById.set(section.id, parentId);
  }

  // Break multi-node cycles by lifting the link that closes a cycle during traversal.
  const visitState = new Map<string, "visiting" | "visited">();
  for (const section of deduped) {
    if (visitState.get(section.id) === "visited") continue;
    const path: string[] = [];
    const pathIndex = new Map<string, number>();
    let current: string | null = section.id;
    while (current !== null && visitState.get(current) !== "visited") {
      const cycleStart = pathIndex.get(current);
      if (cycleStart !== undefined) {
        // Break the cycle at the node in the cycle that we just stepped from.
        const cycleBreaker = path.at(-1)!;
        resolvedParentById.set(cycleBreaker, null);
        break;
      }
      pathIndex.set(current, path.length);
      path.push(current);
      visitState.set(current, "visiting");
      current = resolvedParentById.get(current) ?? null;
    }
    for (const visitedId of path) {
      visitState.set(visitedId, "visited");
    }
  }

  // Enforce max nesting depth iteratively (BFS) so deep chains never cause stack overflow.
  const childrenByParent = new Map<string | null, string[]>();
  for (const section of deduped) {
    const parentId = resolvedParentById.get(section.id) ?? null;
    const children = childrenByParent.get(parentId) ?? [];
    children.push(section.id);
    childrenByParent.set(parentId, children);
  }
  const maxAllowedDepth = SIDEBAR_PROJECT_SECTION_MAX_DEPTH - 1;
  const depthQueue: Array<{
    readonly id: string;
    readonly parentId: string | null;
    readonly depth: number;
  }> = [];
  for (const rootId of childrenByParent.get(null) ?? []) {
    depthQueue.push({ id: rootId, parentId: null, depth: 0 });
  }
  for (let head = 0; head < depthQueue.length; head += 1) {
    const current = depthQueue[head]!;
    const atLimit = current.depth >= maxAllowedDepth;
    const childParentId = atLimit ? current.parentId : current.id;
    const childDepth = atLimit ? maxAllowedDepth : current.depth + 1;
    for (const childId of childrenByParent.get(current.id) ?? []) {
      resolvedParentById.set(childId, childParentId);
      depthQueue.push({ id: childId, parentId: childParentId, depth: childDepth });
    }
  }

  const normalizedSections = deduped.map((section) => {
    const parentId = resolvedParentById.get(section.id) ?? null;
    return parentId === section.parentId ? section : { ...section, parentId };
  });

  const projectSectionByKey: Record<string, string> = {};
  for (const [projectKey, sectionId] of Object.entries(config.projectSectionByKey)) {
    if (projectKey.length > 0 && sectionById.has(sectionId)) {
      projectSectionByKey[projectKey] = sectionId;
    }
  }

  return {
    sections: normalizedSections,
    projectSectionByKey,
  };
}

function normalizeSiblingOrders(
  sections: readonly SidebarProjectSection[],
  parentId: string | null,
): SidebarProjectSection[] {
  const siblings = sections
    .filter((section) => section.parentId === parentId)
    .toSorted(compareSections);
  const orderById = new Map<string, number>();
  siblings.forEach((section, index) => {
    orderById.set(section.id, index);
  });
  return sections.map((section) => {
    const nextOrder = orderById.get(section.id);
    return nextOrder === undefined || nextOrder === section.order
      ? section
      : { ...section, order: nextOrder };
  });
}

/** Returns true if `candidateParentId` equals `sectionId` or lies in `sectionId`'s subtree. */
export function isSectionDescendantOrSelf(
  sections: readonly SidebarProjectSection[],
  candidateParentId: string | null,
  sectionId: string,
): boolean {
  if (candidateParentId === null) return false;
  if (candidateParentId === sectionId) return true;
  const parentById = new Map(sections.map((section) => [section.id, section.parentId] as const));
  const visited = new Set<string>();
  let current: string | null = candidateParentId;
  while (current !== null && !visited.has(current)) {
    if (current === sectionId) return true;
    visited.add(current);
    current = parentById.get(current) ?? null;
  }
  return false;
}

export function canMoveSidebarProjectSection(
  sections: readonly SidebarProjectSection[],
  sectionId: string,
  targetParentId: string | null,
): boolean {
  const exists = sections.some((section) => section.id === sectionId);
  if (!exists) return false;
  if (targetParentId !== null && !sections.some((section) => section.id === targetParentId)) {
    return false;
  }
  return !isSectionDescendantOrSelf(sections, targetParentId, sectionId);
}

export function addSidebarProjectSection(
  rawConfig: SidebarProjectSectionsConfig,
  input: {
    readonly id: string;
    readonly name: string;
    readonly parentId?: string | null;
    readonly color?: ProjectIconColor | undefined;
    readonly icon?: string | undefined;
  },
): SidebarProjectSectionsConfig {
  const config = normalizeSidebarProjectSections(rawConfig);
  const id = input.id.trim();
  const name = input.name.trim();
  if (!id || !name) return config;
  if (config.sections.some((section) => section.id === id)) return config;

  const requestedParentId = input.parentId ?? null;
  const parentId =
    requestedParentId !== null &&
    config.sections.some((section) => section.id === requestedParentId)
      ? requestedParentId
      : null;

  const maxOrder = config.sections
    .filter((section) => section.parentId === parentId)
    .reduce((max, section) => Math.max(max, section.order), -1);

  const nextSection: SidebarProjectSection = {
    id,
    name,
    parentId,
    order: maxOrder + 1,
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.icon !== undefined ? { icon: input.icon } : {}),
  };

  return {
    ...config,
    sections: [...config.sections, nextSection],
  };
}

export function updateSidebarProjectSection(
  rawConfig: SidebarProjectSectionsConfig,
  sectionId: string,
  patch: {
    readonly name?: string;
    readonly color?: ProjectIconColor | null;
    readonly icon?: string | null;
  },
): SidebarProjectSectionsConfig {
  const config = normalizeSidebarProjectSections(rawConfig);
  const existing = config.sections.find((section) => section.id === sectionId);
  if (!existing) return config;

  const nextName = patch.name !== undefined ? patch.name.trim() : existing.name;
  if (!nextName) return config;

  const nextColor = patch.color === undefined ? existing.color : (patch.color ?? undefined);
  const nextIcon = patch.icon === undefined ? existing.icon : (patch.icon ?? undefined);

  const updated: SidebarProjectSection = {
    id: existing.id,
    name: nextName,
    parentId: existing.parentId,
    order: existing.order,
    ...(nextColor !== undefined ? { color: nextColor } : {}),
    ...(nextIcon !== undefined ? { icon: nextIcon } : {}),
  };

  return {
    ...config,
    sections: config.sections.map((section) => (section.id === sectionId ? updated : section)),
  };
}

export function moveSidebarProjectSection(
  rawConfig: SidebarProjectSectionsConfig,
  sectionId: string,
  targetParentId: string | null,
  targetIndex?: number,
): SidebarProjectSectionsConfig {
  const config = normalizeSidebarProjectSections(rawConfig);
  if (!canMoveSidebarProjectSection(config.sections, sectionId, targetParentId)) {
    return config;
  }

  const moving = config.sections.find((section) => section.id === sectionId);
  if (!moving) return config;

  const targetSiblings = config.sections
    .filter((section) => section.parentId === targetParentId && section.id !== sectionId)
    .toSorted(compareSections);

  const clampedIndex =
    targetIndex === undefined
      ? targetSiblings.length
      : Math.max(0, Math.min(targetIndex, targetSiblings.length));

  const reorderedSiblings = targetSiblings.toSpliced(clampedIndex, 0, {
    ...moving,
    parentId: targetParentId,
  });

  const orderById = new Map<string, number>();
  reorderedSiblings.forEach((section, index) => {
    orderById.set(section.id, index);
  });

  let nextSections = config.sections.map((section) => {
    if (section.id === sectionId) {
      return { ...section, parentId: targetParentId, order: orderById.get(sectionId) ?? 0 };
    }
    const siblingOrder = orderById.get(section.id);
    return siblingOrder === undefined ? section : { ...section, order: siblingOrder };
  });

  if (moving.parentId !== targetParentId) {
    nextSections = normalizeSiblingOrders(nextSections, moving.parentId);
  }

  return {
    ...config,
    sections: nextSections,
  };
}

export function reorderSidebarProjectSection(
  rawConfig: SidebarProjectSectionsConfig,
  draggedSectionId: string,
  targetSectionId: string,
): SidebarProjectSectionsConfig {
  const config = normalizeSidebarProjectSections(rawConfig);
  if (draggedSectionId === targetSectionId) return config;
  const dragged = config.sections.find((section) => section.id === draggedSectionId);
  const target = config.sections.find((section) => section.id === targetSectionId);
  if (!dragged || !target) return config;

  if (dragged.parentId === target.parentId) {
    const siblings = config.sections
      .filter((section) => section.parentId === target.parentId)
      .toSorted(compareSections);
    const targetIndex = siblings.findIndex((section) => section.id === targetSectionId);
    if (targetIndex < 0) return config;
    const withoutDragged = siblings.filter((section) => section.id !== draggedSectionId);
    const draggedIndex = siblings.findIndex((section) => section.id === draggedSectionId);
    const insertIndex = draggedIndex < targetIndex ? targetIndex : targetIndex;
    const reordered = withoutDragged.toSpliced(
      Math.min(insertIndex, withoutDragged.length),
      0,
      dragged,
    );
    const orderById = new Map(reordered.map((section, index) => [section.id, index] as const));
    return {
      ...config,
      sections: config.sections.map((section) => {
        const order = orderById.get(section.id);
        return order === undefined ? section : { ...section, order };
      }),
    };
  }

  return moveSidebarProjectSection(config, draggedSectionId, target.id);
}

/**
 * Safely deletes a section without ever deleting any projects:
 * - direct child sections are promoted to `deleted.parentId`
 * - direct projects are promoted to `deleted.parentId` (or uncategorized root if `null`)
 */
export function deleteSidebarProjectSection(
  rawConfig: SidebarProjectSectionsConfig,
  sectionId: string,
): SidebarProjectSectionsConfig {
  const config = normalizeSidebarProjectSections(rawConfig);
  const target = config.sections.find((section) => section.id === sectionId);
  if (!target) return config;

  const promotedParentId = target.parentId;
  const remaining = config.sections.filter((section) => section.id !== sectionId);
  const promotedChildren = remaining
    .filter((section) => section.parentId === sectionId)
    .toSorted(compareSections)
    .map((section) => ({ ...section, parentId: promotedParentId }));

  const promotedChildById = new Map(promotedChildren.map((child) => [child.id, child] as const));

  // Place promoted children right where the deleted section stood among its siblings.
  const parentSiblings = config.sections
    .filter((section) => section.parentId === promotedParentId)
    .toSorted(compareSections);
  const nextParentOrder: SidebarProjectSection[] = [];
  for (const sibling of parentSiblings) {
    if (sibling.id === sectionId) {
      nextParentOrder.push(...promotedChildren);
    } else {
      nextParentOrder.push(sibling);
    }
  }
  const orderById = new Map(nextParentOrder.map((section, index) => [section.id, index] as const));

  const nextSections = remaining.map((section) => {
    const promoted = promotedChildById.get(section.id) ?? section;
    const order = orderById.get(promoted.id);
    return order === undefined ? promoted : { ...promoted, order };
  });

  const nextProjectSectionByKey: Record<string, string> = {};
  for (const [projectKey, assignedSectionId] of Object.entries(config.projectSectionByKey)) {
    if (assignedSectionId === sectionId) {
      if (promotedParentId !== null) {
        nextProjectSectionByKey[projectKey] = promotedParentId;
      }
      // If promotedParentId is null, omit key so the project is safely lifted to top level.
    } else {
      nextProjectSectionByKey[projectKey] = assignedSectionId;
    }
  }

  return {
    sections: nextSections,
    projectSectionByKey: nextProjectSectionByKey,
  };
}

export interface SidebarProjectSectionPeer {
  readonly storageKey: string;
  readonly lookupKeys: readonly string[];
}

export function assignProjectToSidebarSection(
  rawConfig: SidebarProjectSectionsConfig,
  projectKey: string,
  sectionId: string | null,
  aliasKeysToClear: readonly string[] = [],
  peers: readonly SidebarProjectSectionPeer[] = [],
): SidebarProjectSectionsConfig {
  const config = normalizeSidebarProjectSections(rawConfig);
  const key = projectKey.trim();
  if (!key) return config;
  if (sectionId !== null && !config.sections.some((section) => section.id === sectionId)) {
    return config;
  }

  const otherStorageKeys = new Set(
    peers.map((peer) => peer.storageKey).filter((storageKey) => storageKey !== key),
  );
  const nextProjectSectionByKey = { ...config.projectSectionByKey };

  for (const alias of aliasKeysToClear) {
    if (alias === key || otherStorageKeys.has(alias)) continue;
    if (!Object.hasOwn(config.projectSectionByKey, alias)) continue;

    // Before deleting a shared legacy alias key, materialize its section onto any sibling
    // project group that still relies on this alias so untouched siblings never fall out.
    for (const peer of peers) {
      if (peer.storageKey === key) continue;
      if (Object.hasOwn(nextProjectSectionByKey, peer.storageKey)) continue;
      const peerMatch = resolveProjectSectionMatch(config, peer.lookupKeys);
      if (peerMatch !== null && peerMatch.matchedKey === alias) {
        nextProjectSectionByKey[peer.storageKey] = peerMatch.sectionId;
      }
    }

    delete nextProjectSectionByKey[alias];
  }

  if (sectionId === null) {
    delete nextProjectSectionByKey[key];
  } else {
    nextProjectSectionByKey[key] = sectionId;
  }

  return {
    ...config,
    projectSectionByKey: nextProjectSectionByKey,
  };
}

export interface SidebarProjectSectionKeyMember {
  readonly environmentId: EnvironmentId;
  readonly id: ProjectId;
  readonly workspaceRoot: string;
  readonly physicalProjectKey: string;
  readonly repositoryIdentity?: RepositoryIdentity | null | undefined;
  readonly isScratch?: true;
}

const REPO_PATH_GROUPING_SETTINGS: ProjectGroupingSettings = {
  sidebarProjectGroupingMode: "repository_path",
  sidebarProjectGroupingOverrides: {},
};

const REPO_GROUPING_SETTINGS: ProjectGroupingSettings = {
  sidebarProjectGroupingMode: "repository",
  sidebarProjectGroupingOverrides: {},
};

/**
 * Resolves the canonical key under which a project group's section assignment is stored.
 * Scratch groups use their stable cross-environment `projectKey` (`\0no-project`) so
 * filtering out the representative environment never detaches them from their section.
 */
export function sidebarProjectSectionStorageKey(input: {
  readonly isScratch?: boolean | undefined;
  readonly projectKey: string;
  readonly settingsKey: string;
}): string {
  return input.isScratch ? input.projectKey : input.settingsKey;
}

/**
 * Returns ordered fallback keys for matching a project group's section assignment across
 * grouping-mode switches (`repository` / `repository_path` / `separate`) and multi-environment
 * scratch filtering. Pass `otherStorageKeys` to skip fallback keys owned by other project groups.
 */
export function sidebarProjectSectionLookupKeys(input: {
  readonly isScratch?: boolean | undefined;
  readonly projectKey: string;
  readonly settingsKey: string;
  readonly memberProjects: readonly SidebarProjectSectionKeyMember[];
  readonly otherStorageKeys?: ReadonlySet<string> | undefined;
}): string[] {
  const storageKey = sidebarProjectSectionStorageKey(input);
  const keys: string[] = [];
  const add = (value: string | null | undefined, allowOwnedByOther = false) => {
    if (!value || value.length === 0 || keys.includes(value)) return;
    if (!allowOwnedByOther && value !== storageKey && input.otherStorageKeys?.has(value)) return;
    keys.push(value);
  };
  if (input.isScratch) {
    add(input.projectKey, true);
    add(input.settingsKey);
    for (const member of input.memberProjects) {
      add(member.physicalProjectKey);
    }
    return keys;
  }
  add(input.settingsKey, true);
  add(input.projectKey);
  for (const member of input.memberProjects) {
    add(member.physicalProjectKey);
  }
  for (const member of input.memberProjects) {
    if (!member.repositoryIdentity) continue;
    const projectForGrouping = {
      environmentId: member.environmentId,
      id: member.id,
      workspaceRoot: member.workspaceRoot,
      repositoryIdentity: member.repositoryIdentity,
    };
    add(deriveLogicalProjectKeyFromSettings(projectForGrouping, REPO_PATH_GROUPING_SETTINGS));
    add(deriveLogicalProjectKeyFromSettings(projectForGrouping, REPO_GROUPING_SETTINGS));
  }
  return keys;
}

/**
 * Pure guard for whether dropping `draggedProject` onto `targetProject` is allowed:
 * - cross-section drops are always allowed when sections exist (moves project to target's section)
 * - same-section drops only allow manual reordering within the same pin/archive bucket
 */
export function canDropProjectOnProjectFolder(input: {
  readonly hasSections: boolean;
  readonly manualProjectOrder: boolean;
  readonly draggedProjectKey: string | null;
  readonly targetProjectKey: string;
  readonly draggedSectionId: string | null;
  readonly targetSectionId: string | null;
  readonly draggedBucket: "archived" | "pinned" | "open";
  readonly targetBucket: "archived" | "pinned" | "open";
}): boolean {
  if (input.draggedProjectKey === null || input.draggedProjectKey === input.targetProjectKey) {
    return false;
  }
  if (input.hasSections && input.draggedSectionId !== input.targetSectionId) {
    return true;
  }
  return input.manualProjectOrder && input.draggedBucket === input.targetBucket;
}

function resolveProjectSectionMatch(
  config: SidebarProjectSectionsConfig,
  projectKeys: string | readonly string[],
): { readonly matchedKey: string; readonly sectionId: string } | null {
  const keys = typeof projectKeys === "string" ? [projectKeys] : projectKeys;
  for (const key of keys) {
    const sectionId = config.projectSectionByKey[key];
    if (sectionId !== undefined) return { matchedKey: key, sectionId };
  }
  return null;
}

export function resolveProjectSectionId(
  config: SidebarProjectSectionsConfig,
  projectKeys: string | readonly string[],
): string | null {
  return resolveProjectSectionMatch(config, projectKeys)?.sectionId ?? null;
}

function defaultMatchesSearch(text: string, query: string): boolean {
  return text
    .normalize("NFC")
    .toLocaleLowerCase()
    .includes(query.normalize("NFC").toLocaleLowerCase());
}

export function buildSidebarSectionTree<TProject>(input: {
  readonly config: SidebarProjectSectionsConfig;
  readonly projects: readonly TProject[];
  readonly getProjectKeys: (project: TProject) => string | readonly string[];
  readonly expandedById: Readonly<Record<string, boolean>>;
  readonly searchQuery?: string;
  readonly matchesSearch?: (text: string, query: string) => boolean;
  readonly getProjectSearchText?: (project: TProject) => string;
  /** When true (e.g. multi-environment or project scope filter active), hide empty sections. */
  readonly hideEmptySections?: boolean;
  readonly getProjectStatus?: (project: TProject) => {
    readonly dot: SidebarSectionStatusDot;
    readonly threadCount: number;
  };
}): SidebarSectionTreeResult<TProject> {
  const config = normalizeSidebarProjectSections(input.config);
  const query = input.searchQuery?.trim() ?? "";
  const isSearching = query.length > 0;
  const matchesSearch = input.matchesSearch ?? defaultMatchesSearch;
  const getProjectSearchText = input.getProjectSearchText ?? (() => "");

  const sectionsByParent = new Map<string | null, SidebarProjectSection[]>();
  for (const section of config.sections) {
    const siblings = sectionsByParent.get(section.parentId) ?? [];
    siblings.push(section);
    sectionsByParent.set(section.parentId, siblings);
  }
  for (const siblings of sectionsByParent.values()) {
    siblings.sort(compareSections);
  }

  const projectsBySection = new Map<string | null, TProject[]>();
  for (const project of input.projects) {
    const sectionId = resolveProjectSectionId(config, input.getProjectKeys(project));
    const bucket = projectsBySection.get(sectionId) ?? [];
    bucket.push(project);
    projectsBySection.set(sectionId, bucket);
  }

  // Iterative post-order construction so arbitrarily deep inputs never overflow the call stack.
  interface BuildFrame {
    readonly section: SidebarProjectSection;
    readonly depth: number;
    readonly sectionNameMatched: boolean;
    readonly ancestorMatchedSearch: boolean;
    readonly keepWholeSubtreeForSearch: boolean;
    readonly directProjects: readonly TProject[];
    readonly children: readonly SidebarProjectSection[];
    childIndex: number;
    readonly builtChildren: SidebarSectionTreeNode<TProject>[];
    anyChildMatched: boolean;
  }

  const makeFrame = (
    section: SidebarProjectSection,
    depth: number,
    ancestorMatchedSearch: boolean,
  ): BuildFrame => {
    const sectionNameMatched = isSearching && matchesSearch(section.name, query);
    const keepWholeSubtreeForSearch = ancestorMatchedSearch || sectionNameMatched;
    const rawDirectProjects = projectsBySection.get(section.id) ?? [];
    const directProjects =
      isSearching && !keepWholeSubtreeForSearch
        ? rawDirectProjects.filter((project) => matchesSearch(getProjectSearchText(project), query))
        : rawDirectProjects;
    return {
      section,
      depth,
      sectionNameMatched,
      ancestorMatchedSearch,
      keepWholeSubtreeForSearch,
      directProjects,
      children: sectionsByParent.get(section.id) ?? [],
      childIndex: 0,
      builtChildren: [],
      anyChildMatched: false,
    };
  };

  const finalizeFrame = (
    frame: BuildFrame,
  ): {
    readonly node: SidebarSectionTreeNode<TProject>;
    readonly matched: boolean;
  } | null => {
    const directProjectMatched = isSearching && frame.directProjects.length > 0;
    const matched = isSearching
      ? frame.sectionNameMatched || directProjectMatched || frame.anyChildMatched
      : true;

    let projectCount = frame.directProjects.length;
    let threadCount = 0;
    let dot: SidebarSectionStatusDot = null;

    if (input.getProjectStatus) {
      for (const project of frame.directProjects) {
        const status = input.getProjectStatus(project);
        threadCount += status.threadCount;
        dot = mergeSidebarSectionStatusDot(dot, status.dot);
      }
    }

    for (const childNode of frame.builtChildren) {
      projectCount += childNode.aggregate.projectCount;
      threadCount += childNode.aggregate.threadCount;
      dot = mergeSidebarSectionStatusDot(dot, childNode.aggregate.dot);
    }

    if (isSearching) {
      if (!matched && !frame.ancestorMatchedSearch) return null;
      if (input.hideEmptySections && projectCount === 0) return null;
    } else if (input.hideEmptySections && projectCount === 0) {
      return null;
    }

    const forcedExpandedBySearch =
      isSearching &&
      (directProjectMatched ||
        frame.anyChildMatched ||
        (frame.sectionNameMatched &&
          (frame.builtChildren.length > 0 || frame.directProjects.length > 0)));
    const expanded = forcedExpandedBySearch || (input.expandedById[frame.section.id] ?? true);

    return {
      node: {
        section: frame.section,
        depth: frame.depth,
        parentId: frame.section.parentId,
        childSections: frame.builtChildren,
        directProjects: frame.directProjects,
        expanded,
        forcedExpandedBySearch,
        aggregate: {
          projectCount,
          threadCount,
          dot,
        },
      },
      matched,
    };
  };

  const rootSections: SidebarSectionTreeNode<TProject>[] = [];
  for (const rootSection of sectionsByParent.get(null) ?? []) {
    const stack: BuildFrame[] = [makeFrame(rootSection, 0, false)];
    while (stack.length > 0) {
      const top = stack.at(-1)!;
      if (top.childIndex < top.children.length) {
        const nextChild = top.children[top.childIndex]!;
        top.childIndex += 1;
        stack.push(makeFrame(nextChild, top.depth + 1, top.keepWholeSubtreeForSearch));
        continue;
      }
      stack.pop();
      const result = finalizeFrame(top);
      if (!result) continue;
      if (stack.length === 0) {
        rootSections.push(result.node);
      } else {
        const parent = stack.at(-1)!;
        parent.builtChildren.push(result.node);
        if (result.matched) parent.anyChildMatched = true;
      }
    }
  }

  const rawUnsectioned = projectsBySection.get(null) ?? [];
  const unsectionedProjects = isSearching
    ? rawUnsectioned.filter((project) => matchesSearch(getProjectSearchText(project), query))
    : rawUnsectioned;

  return {
    rootSections,
    unsectionedProjects,
  };
}

export function flattenSidebarSectionTree<TProject>(
  tree: SidebarSectionTreeResult<TProject>,
): FlatSidebarSectionTreeRow<TProject>[] {
  const rows: FlatSidebarSectionTreeRow<TProject>[] = [];
  const stack: Array<
    | { readonly kind: "node"; readonly node: SidebarSectionTreeNode<TProject> }
    | {
        readonly kind: "projects";
        readonly projects: readonly TProject[];
        readonly sectionId: string;
        readonly depth: number;
      }
  > = [];

  for (let index = tree.rootSections.length - 1; index >= 0; index -= 1) {
    stack.push({ kind: "node", node: tree.rootSections[index]! });
  }

  while (stack.length > 0) {
    const entry = stack.pop()!;
    if (entry.kind === "projects") {
      for (const project of entry.projects) {
        rows.push({
          kind: "project",
          project,
          sectionId: entry.sectionId,
          depth: entry.depth,
        });
      }
      continue;
    }
    const { node } = entry;
    rows.push({ kind: "section", node, depth: node.depth });
    if (!node.expanded) continue;
    if (node.directProjects.length > 0) {
      stack.push({
        kind: "projects",
        projects: node.directProjects,
        sectionId: node.section.id,
        depth: node.depth + 1,
      });
    }
    for (let index = node.childSections.length - 1; index >= 0; index -= 1) {
      stack.push({ kind: "node", node: node.childSections[index]! });
    }
  }

  for (const project of tree.unsectionedProjects) {
    rows.push({
      kind: "project",
      project,
      sectionId: null,
      depth: 0,
    });
  }

  return rows;
}

/**
 * Lists all sections in depth-first tree order for "Move to section" menus.
 * Pass `excludeSubtreeOfSectionId` when moving a section so it cannot move into itself or a descendant.
 */
export function listSidebarSectionMoveTargets(
  rawConfig: SidebarProjectSectionsConfig,
  options?: { readonly excludeSubtreeOfSectionId?: string },
): SidebarSectionMoveTarget[] {
  const config = normalizeSidebarProjectSections(rawConfig);
  const excludeId = options?.excludeSubtreeOfSectionId;
  const sectionsByParent = new Map<string | null, SidebarProjectSection[]>();
  for (const section of config.sections) {
    const siblings = sectionsByParent.get(section.parentId) ?? [];
    siblings.push(section);
    sectionsByParent.set(section.parentId, siblings);
  }
  for (const siblings of sectionsByParent.values()) {
    siblings.sort(compareSections);
  }

  const targets: SidebarSectionMoveTarget[] = [];
  const stack: Array<{ readonly section: SidebarProjectSection; readonly depth: number }> = [];
  const roots = sectionsByParent.get(null) ?? [];
  for (let index = roots.length - 1; index >= 0; index -= 1) {
    stack.push({ section: roots[index]!, depth: 0 });
  }
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (excludeId !== undefined && current.section.id === excludeId) continue;
    targets.push({ section: current.section, depth: current.depth });
    const children = sectionsByParent.get(current.section.id) ?? [];
    for (let index = children.length - 1; index >= 0; index -= 1) {
      stack.push({ section: children[index]!, depth: current.depth + 1 });
    }
  }
  return targets;
}
