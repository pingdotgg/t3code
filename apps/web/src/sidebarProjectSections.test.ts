import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type SidebarProjectSectionsConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addSidebarProjectSection,
  assignProjectToSidebarSection,
  buildSidebarSectionTree,
  canDropProjectOnProjectFolder,
  canMoveSidebarProjectSection,
  deleteSidebarProjectSection,
  flattenSidebarSectionTree,
  isSectionDescendantOrSelf,
  listSidebarSectionMoveTargets,
  mergeSidebarSectionStatusDot,
  moveSidebarProjectSection,
  normalizeSidebarProjectSections,
  reorderSidebarProjectSection,
  resolveProjectSectionId,
  SIDEBAR_PROJECT_SECTION_MAX_DEPTH,
  sidebarProjectSectionLookupKeys,
  sidebarProjectSectionStorageKey,
  updateSidebarProjectSection,
  type SidebarSectionStatusDot,
} from "./sidebarProjectSections";

interface TestProject {
  readonly key: string;
  readonly name: string;
  readonly dot?: SidebarSectionStatusDot;
  readonly threadCount?: number;
}

const emptyConfig: SidebarProjectSectionsConfig = {
  sections: [],
  projectSectionByKey: {},
};

describe("sidebarProjectSections", () => {
  it("normalizes dangling parentIds, self-cycles, and multi-node cycles without infinite loops", () => {
    const corrupt: SidebarProjectSectionsConfig = {
      sections: [
        { id: "orphan", name: "Orphan", parentId: "missing", order: 0 },
        { id: "self", name: "Self", parentId: "self", order: 1 },
        { id: "a", name: "A", parentId: "c", order: 2 },
        { id: "b", name: "B", parentId: "a", order: 3 },
        { id: "c", name: "C", parentId: "b", order: 4 },
      ],
      projectSectionByKey: {
        "local:/p1": "orphan",
        "local:/p2": "does-not-exist",
      },
    };

    const normalized = normalizeSidebarProjectSections(corrupt);
    const byId = new Map(normalized.sections.map((section) => [section.id, section]));

    expect(byId.get("orphan")?.parentId).toBeNull();
    expect(byId.get("self")?.parentId).toBeNull();
    // At least one node in the a->c->b->a cycle must have been lifted to root.
    const cycleRoots = ["a", "b", "c"].filter((id) => byId.get(id)?.parentId === null);
    expect(cycleRoots.length).toBeGreaterThanOrEqual(1);
    expect(normalized.projectSectionByKey).toEqual({ "local:/p1": "orphan" });

    // Tree building terminates cleanly and visits every section once.
    const tree = buildSidebarSectionTree<TestProject>({
      config: normalized,
      projects: [{ key: "local:/p1", name: "P1" }],
      getProjectKeys: (project) => project.key,
      expandedById: {},
    });
    const rows = flattenSidebarSectionTree(tree);
    expect(rows.filter((row) => row.kind === "section")).toHaveLength(5);
  });

  it("supports deeply nested sections (5+ levels) and prevents moving into self or descendants", () => {
    let config = emptyConfig;
    const ids = ["lvl0", "lvl1", "lvl2", "lvl3", "lvl4", "lvl5"];
    ids.forEach((id, index) => {
      config = addSidebarProjectSection(config, {
        id,
        name: `Level ${index}`,
        parentId: index === 0 ? null : ids[index - 1]!,
      });
    });
    config = assignProjectToSidebarSection(config, "local:/deep", "lvl5");

    expect(isSectionDescendantOrSelf(config.sections, "lvl0", "lvl0")).toBe(true);
    expect(isSectionDescendantOrSelf(config.sections, "lvl5", "lvl0")).toBe(true);
    expect(isSectionDescendantOrSelf(config.sections, "lvl0", "lvl5")).toBe(false);

    expect(canMoveSidebarProjectSection(config.sections, "lvl1", "lvl1")).toBe(false);
    expect(canMoveSidebarProjectSection(config.sections, "lvl1", "lvl4")).toBe(false);
    expect(canMoveSidebarProjectSection(config.sections, "lvl4", "lvl0")).toBe(true);
    expect(canMoveSidebarProjectSection(config.sections, "lvl4", null)).toBe(true);

    // Attempting an illegal cyclic move is a no-op.
    const unchanged = moveSidebarProjectSection(config, "lvl1", "lvl5");
    expect(unchanged).toEqual(config);

    // Move targets exclude self and descendants.
    const targetsForLvl2 = listSidebarSectionMoveTargets(config, {
      excludeSubtreeOfSectionId: "lvl2",
    });
    expect(targetsForLvl2.map((entry) => entry.section.id)).toEqual(["lvl0", "lvl1"]);

    // Deep tree builds with exact depth levels.
    const tree = buildSidebarSectionTree<TestProject>({
      config,
      projects: [{ key: "local:/deep", name: "Deep Repo" }],
      getProjectKeys: (project) => project.key,
      expandedById: {},
    });
    const rows = flattenSidebarSectionTree(tree);
    expect(
      rows.map((row) =>
        row.kind === "section"
          ? `${row.node.section.id}@${row.depth}`
          : `${row.project.key}@${row.depth}`,
      ),
    ).toEqual(["lvl0@0", "lvl1@1", "lvl2@2", "lvl3@3", "lvl4@4", "lvl5@5", "local:/deep@6"]);
  });

  it("safely deletes sections by promoting direct child sections and projects to parentId without losing projects", () => {
    let config = emptyConfig;
    config = addSidebarProjectSection(config, { id: "work", name: "Work", parentId: null });
    config = addSidebarProjectSection(config, { id: "backend", name: "Backend", parentId: "work" });
    config = addSidebarProjectSection(config, { id: "api", name: "API", parentId: "backend" });
    config = assignProjectToSidebarSection(config, "local:/srv", "backend");
    config = assignProjectToSidebarSection(config, "local:/gateway", "api");

    // Delete middle section "backend": child "api" and project "local:/srv" promote to "work".
    const afterDeleteMiddle = deleteSidebarProjectSection(config, "backend");
    expect(afterDeleteMiddle.sections.map((section) => [section.id, section.parentId])).toEqual([
      ["work", null],
      ["api", "work"],
    ]);
    expect(afterDeleteMiddle.projectSectionByKey).toEqual({
      "local:/srv": "work",
      "local:/gateway": "api",
    });

    // Delete root section "work": child "api" promotes to root, project "local:/srv" lifts to uncategorized.
    const afterDeleteRoot = deleteSidebarProjectSection(afterDeleteMiddle, "work");
    expect(afterDeleteRoot.sections.map((section) => [section.id, section.parentId])).toEqual([
      ["api", null],
    ]);
    expect(afterDeleteRoot.projectSectionByKey).toEqual({
      "local:/gateway": "api",
    });
  });

  it("keeps empty sections visible by default, hides them when environment/scope filter is active, and auto-expands ancestors during search", () => {
    let config = emptyConfig;
    config = addSidebarProjectSection(config, { id: "hardware", name: "Hardware", parentId: null });
    config = addSidebarProjectSection(config, {
      id: "firmware",
      name: "Firmware",
      parentId: "hardware",
    });
    config = addSidebarProjectSection(config, {
      id: "empty",
      name: "Empty Bucket",
      parentId: null,
    });
    config = assignProjectToSidebarSection(config, "local:/foc", "firmware");

    const projects: TestProject[] = [
      { key: "local:/foc", name: "Project FOC", dot: "working", threadCount: 2 },
      { key: "local:/blog", name: "Personal Blog", dot: null, threadCount: 0 },
    ];
    const expandedById = { hardware: false, firmware: false, empty: true };

    // 1. Default unfiltered state: empty section is visible, collapsed sections stay collapsed.
    const unfiltered = buildSidebarSectionTree({
      config,
      projects,
      getProjectKeys: (project) => project.key,
      expandedById,
      getProjectSearchText: (project) => project.name,
      getProjectStatus: (project) => ({
        dot: project.dot ?? null,
        threadCount: project.threadCount ?? 0,
      }),
    });
    expect(unfiltered.rootSections.map((node) => node.section.id)).toEqual(["hardware", "empty"]);
    expect(unfiltered.rootSections[0]?.expanded).toBe(false);
    expect(unfiltered.rootSections[0]?.aggregate).toEqual({
      projectCount: 1,
      threadCount: 2,
      dot: "working",
    });

    // 2. Search matching a deep project: temporarily expands ancestors, hides non-matching empty section.
    const searched = buildSidebarSectionTree({
      config,
      projects,
      getProjectKeys: (project) => project.key,
      expandedById,
      searchQuery: "FOC",
      getProjectSearchText: (project) => project.name,
    });
    expect(searched.rootSections.map((node) => node.section.id)).toEqual(["hardware"]);
    expect(searched.rootSections[0]?.expanded).toBe(true);
    expect(searched.rootSections[0]?.forcedExpandedBySearch).toBe(true);
    expect(searched.rootSections[0]?.childSections[0]?.expanded).toBe(true);
    expect(searched.unsectionedProjects).toEqual([]);

    // 3. Clearing search restores original collapsed state without mutating expandedById.
    const cleared = buildSidebarSectionTree({
      config,
      projects,
      getProjectKeys: (project) => project.key,
      expandedById,
      searchQuery: "",
      getProjectSearchText: (project) => project.name,
    });
    expect(cleared.rootSections[0]?.expanded).toBe(false);
    expect(cleared.rootSections[0]?.forcedExpandedBySearch).toBe(false);

    // 4. Environment filter active (`hideEmptySections: true`): hides empty sections.
    const envFiltered = buildSidebarSectionTree({
      config,
      projects,
      getProjectKeys: (project) => project.key,
      expandedById,
      hideEmptySections: true,
    });
    expect(envFiltered.rootSections.map((node) => node.section.id)).toEqual(["hardware"]);
  });

  it("aggregates collapsed status dots with attention > failed > working > unread priority", () => {
    let config = emptyConfig;
    config = addSidebarProjectSection(config, { id: "root", name: "Root", parentId: null });
    config = addSidebarProjectSection(config, { id: "sub", name: "Sub", parentId: "root" });
    config = assignProjectToSidebarSection(config, "local:/p1", "root");
    config = assignProjectToSidebarSection(config, "local:/p2", "sub");

    const buildWithDots = (rootDot: SidebarSectionStatusDot, subDot: SidebarSectionStatusDot) =>
      buildSidebarSectionTree<TestProject>({
        config,
        projects: [
          { key: "local:/p1", name: "P1", dot: rootDot, threadCount: 1 },
          { key: "local:/p2", name: "P2", dot: subDot, threadCount: 3 },
        ],
        getProjectKeys: (project) => project.key,
        expandedById: { root: false },
        getProjectStatus: (project) => ({
          dot: project.dot ?? null,
          threadCount: project.threadCount ?? 0,
        }),
      }).rootSections[0]!.aggregate;

    expect(buildWithDots("unread", "working")).toEqual({
      projectCount: 2,
      threadCount: 4,
      dot: "working",
    });
    expect(buildWithDots("working", "failed")).toEqual({
      projectCount: 2,
      threadCount: 4,
      dot: "failed",
    });
    expect(buildWithDots("failed", "attention")).toEqual({
      projectCount: 2,
      threadCount: 4,
      dot: "attention",
    });
    // Coordinator-only projects (threadCount 0) still bubble unread/working/failed/attention up deeply nested collapsed sections.
    expect(buildWithDots(null, "unread")).toEqual({
      projectCount: 2,
      threadCount: 4,
      dot: "unread",
    });
    expect(
      mergeSidebarSectionStatusDot(
        mergeSidebarSectionStatusDot(null, "unread"),
        mergeSidebarSectionStatusDot("working", null),
      ),
    ).toBe("working");
    expect(mergeSidebarSectionStatusDot("unread", "attention")).toBe("attention");
  });

  it("supports renaming, color updates, and sibling reordering", () => {
    let config = emptyConfig;
    config = addSidebarProjectSection(config, {
      id: "s1",
      name: "Alpha",
      parentId: null,
      color: "blue",
    });
    config = addSidebarProjectSection(config, { id: "s2", name: "Beta", parentId: null });
    config = updateSidebarProjectSection(config, "s1", { name: "Alpha Prime", color: "emerald" });

    expect(config.sections.find((s) => s.id === "s1")).toMatchObject({
      name: "Alpha Prime",
      color: "emerald",
    });

    const reordered = reorderSidebarProjectSection(config, "s2", "s1");
    const tree = buildSidebarSectionTree<TestProject>({
      config: reordered,
      projects: [],
      getProjectKeys: (p) => p.key,
      expandedById: {},
    });
    expect(tree.rootSections.map((node) => node.section.id)).toEqual(["s2", "s1"]);
  });

  it("caps very deep chains iteratively at SIDEBAR_PROJECT_SECTION_MAX_DEPTH without stack overflow", () => {
    const chainLength = 400;
    const sections = Array.from({ length: chainLength }, (_, index) => ({
      id: `deep-${index}`,
      name: `Deep ${index}`,
      parentId: index === 0 ? null : `deep-${index - 1}`,
      order: 0,
    }));
    const config: SidebarProjectSectionsConfig = {
      sections,
      projectSectionByKey: { "local:/leaf": `deep-${chainLength - 1}` },
    };

    const normalized = normalizeSidebarProjectSections(config);
    expect(normalized.sections).toHaveLength(chainLength);

    const tree = buildSidebarSectionTree<TestProject>({
      config: normalized,
      projects: [{ key: "local:/leaf", name: "Leaf" }],
      getProjectKeys: (p) => p.key,
      expandedById: {},
    });
    const rows = flattenSidebarSectionTree(tree);
    const maxSectionDepth = rows
      .filter((row) => row.kind === "section")
      .reduce((max, row) => Math.max(max, row.depth), 0);
    expect(maxSectionDepth).toBe(SIDEBAR_PROJECT_SECTION_MAX_DEPTH - 1);
    expect(rows.some((row) => row.kind === "project" && row.project.key === "local:/leaf")).toBe(
      true,
    );

    const targets = listSidebarSectionMoveTargets(normalized);
    expect(targets).toHaveLength(chainLength);
    expect(Math.max(...targets.map((entry) => entry.depth))).toBe(
      SIDEBAR_PROJECT_SECTION_MAX_DEPTH - 1,
    );
  });

  it("preserves section membership across grouping modes and scratch environment filtering, and cleans alias keys", () => {
    const repoIdentity = {
      canonicalKey: "github.com/org/mono",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/org/mono.git",
      },
      provider: SourceControlProviderKind.make("github"),
      owner: "org",
      name: "mono",
      displayName: "org/mono",
      rootPath: "/projects/mono",
    };
    const member = {
      environmentId: EnvironmentId.make("local"),
      id: ProjectId.make("proj-web"),
      workspaceRoot: "/projects/mono/apps/web",
      physicalProjectKey: "local:/projects/mono/apps/web",
      repositoryIdentity: repoIdentity,
    };

    let config = addSidebarProjectSection(emptyConfig, {
      id: "sec-1",
      name: "Apps",
      parentId: null,
    });
    // Assigned while in repository grouping mode (`github.com/org/mono`)
    config = assignProjectToSidebarSection(config, "github.com/org/mono", "sec-1");

    // Switching to separate mode still resolves via canonical repository fallback key.
    const separateLookupKeys = sidebarProjectSectionLookupKeys({
      projectKey: "local:/projects/mono/apps/web",
      settingsKey: "local:/projects/mono/apps/web",
      memberProjects: [member],
    });
    expect(resolveProjectSectionId(config, separateLookupKeys)).toBe("sec-1");

    // Moving to root clears old alias keys so it does not snap back into "sec-1".
    const cleared = assignProjectToSidebarSection(
      config,
      "local:/projects/mono/apps/web",
      null,
      separateLookupKeys,
    );
    expect(cleared.projectSectionByKey).toEqual({});
    expect(resolveProjectSectionId(cleared, separateLookupKeys)).toBeNull();

    // Scratch project uses stable `\0no-project` storage key across environment filters.
    const scratchStorageKey = sidebarProjectSectionStorageKey({
      isScratch: true,
      projectKey: "\0no-project",
      settingsKey: "env-a:/scratch",
    });
    expect(scratchStorageKey).toBe("\0no-project");
    const scratchConfig = assignProjectToSidebarSection(config, scratchStorageKey, "sec-1");
    const filteredScratchLookup = sidebarProjectSectionLookupKeys({
      isScratch: true,
      projectKey: "\0no-project",
      settingsKey: "env-b:/scratch",
      memberProjects: [
        {
          environmentId: EnvironmentId.make("env-b"),
          id: ProjectId.make("scratch-b"),
          workspaceRoot: "/scratch",
          physicalProjectKey: "env-b:/scratch",
          repositoryIdentity: null,
          isScratch: true,
        },
      ],
    });
    expect(resolveProjectSectionId(scratchConfig, filteredScratchLookup)).toBe("sec-1");
  });

  it("enforces same-section manual/bucket boundaries while allowing cross-section project drops", () => {
    // Non-manual sort: same-section drop rejected, cross-section drop allowed.
    expect(
      canDropProjectOnProjectFolder({
        hasSections: true,
        manualProjectOrder: false,
        draggedProjectKey: "local:/a",
        targetProjectKey: "local:/b",
        draggedSectionId: "sec-1",
        targetSectionId: "sec-1",
        draggedBucket: "open",
        targetBucket: "open",
      }),
    ).toBe(false);
    expect(
      canDropProjectOnProjectFolder({
        hasSections: true,
        manualProjectOrder: false,
        draggedProjectKey: "local:/a",
        targetProjectKey: "local:/b",
        draggedSectionId: "sec-1",
        targetSectionId: null,
        draggedBucket: "open",
        targetBucket: "open",
      }),
    ).toBe(true);

    // Manual sort, same section: pinned vs open rejected, open vs open allowed.
    expect(
      canDropProjectOnProjectFolder({
        hasSections: true,
        manualProjectOrder: true,
        draggedProjectKey: "local:/a",
        targetProjectKey: "local:/b",
        draggedSectionId: "sec-1",
        targetSectionId: "sec-1",
        draggedBucket: "pinned",
        targetBucket: "open",
      }),
    ).toBe(false);
    expect(
      canDropProjectOnProjectFolder({
        hasSections: true,
        manualProjectOrder: true,
        draggedProjectKey: "local:/a",
        targetProjectKey: "local:/b",
        draggedSectionId: "sec-1",
        targetSectionId: "sec-1",
        draggedBucket: "open",
        targetBucket: "open",
      }),
    ).toBe(true);
  });

  it("does not let repository_path subfolders borrow or clear the repository root section key", () => {
    const config: SidebarProjectSectionsConfig = {
      sections: [
        { id: "core", name: "Core", parentId: null, order: 0 },
        { id: "web", name: "Web", parentId: null, order: 1 },
      ],
      projectSectionByKey: {},
    };
    const rootMember = {
      environmentId: EnvironmentId.make("local"),
      id: ProjectId.make("mono-root"),
      workspaceRoot: "/projects/mono",
      physicalProjectKey: "local:/projects/mono",
      repositoryIdentity: {
        canonicalKey: "github.com/org/mono",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://github.com/org/mono.git",
        },
        displayName: "org/mono",
        provider: SourceControlProviderKind.make("github"),
        owner: "org",
        name: "mono",
        rootPath: "/projects/mono",
        relativePath: null,
      },
    };
    const subMember = {
      environmentId: EnvironmentId.make("local"),
      id: ProjectId.make("mono-web"),
      workspaceRoot: "/projects/mono/apps/web",
      physicalProjectKey: "local:/projects/mono/apps/web",
      repositoryIdentity: {
        canonicalKey: "github.com/org/mono",
        locator: {
          source: "git-remote" as const,
          remoteName: "origin",
          remoteUrl: "https://github.com/org/mono.git",
        },
        displayName: "org/mono",
        provider: SourceControlProviderKind.make("github"),
        owner: "org",
        name: "mono",
        rootPath: "/projects/mono",
        relativePath: "apps/web",
      },
    };

    const rootStorageKey = "github.com/org/mono";
    const subStorageKey = "github.com/org/mono::apps/web";

    const rootLookup = sidebarProjectSectionLookupKeys({
      projectKey: rootStorageKey,
      settingsKey: rootStorageKey,
      memberProjects: [rootMember],
      otherStorageKeys: new Set([subStorageKey]),
    });
    const subLookup = sidebarProjectSectionLookupKeys({
      projectKey: subStorageKey,
      settingsKey: subStorageKey,
      memberProjects: [subMember],
      otherStorageKeys: new Set([rootStorageKey]),
    });
    const peers = [
      { storageKey: rootStorageKey, lookupKeys: rootLookup },
      { storageKey: subStorageKey, lookupKeys: subLookup },
    ];

    // Subfolder lookup must skip root's storageKey so root assignment never hijacks apps/web.
    expect(subLookup).not.toContain(rootStorageKey);

    const withRootInCore = assignProjectToSidebarSection(
      config,
      rootStorageKey,
      "core",
      rootLookup,
      peers,
    );
    expect(resolveProjectSectionId(withRootInCore, rootLookup)).toBe("core");
    expect(resolveProjectSectionId(withRootInCore, subLookup)).toBeNull();

    // Moving apps/web to Web or back to top level must never delete root's key even if passed as alias.
    const withSubInWeb = assignProjectToSidebarSection(
      withRootInCore,
      subStorageKey,
      "web",
      [...subLookup, rootStorageKey],
      peers,
    );
    expect(resolveProjectSectionId(withSubInWeb, rootLookup)).toBe("core");
    expect(resolveProjectSectionId(withSubInWeb, subLookup)).toBe("web");

    const withSubAtTop = assignProjectToSidebarSection(
      withSubInWeb,
      subStorageKey,
      null,
      [...subLookup, rootStorageKey],
      peers,
    );
    expect(resolveProjectSectionId(withSubAtTop, rootLookup)).toBe("core");
    expect(resolveProjectSectionId(withSubAtTop, subLookup)).toBeNull();
  });

  it("materializes shared legacy repo keys onto untouched separate-mode siblings before cleanup", () => {
    const repoIdentity = {
      canonicalKey: "github.com/org/mono",
      locator: {
        source: "git-remote" as const,
        remoteName: "origin",
        remoteUrl: "https://github.com/org/mono.git",
      },
      displayName: "org/mono",
      provider: SourceControlProviderKind.make("github"),
      owner: "org",
      name: "mono",
      rootPath: "/projects/mono",
      relativePath: null,
    };
    const localStorageKey = "local:/projects/mono";
    const vpsStorageKey = "vps:/projects/mono";
    const localLookup = sidebarProjectSectionLookupKeys({
      projectKey: localStorageKey,
      settingsKey: localStorageKey,
      memberProjects: [
        {
          environmentId: EnvironmentId.make("local"),
          id: ProjectId.make("mono-local"),
          workspaceRoot: "/projects/mono",
          physicalProjectKey: localStorageKey,
          repositoryIdentity: repoIdentity,
        },
      ],
      otherStorageKeys: new Set([vpsStorageKey]),
    });
    const vpsLookup = sidebarProjectSectionLookupKeys({
      projectKey: vpsStorageKey,
      settingsKey: vpsStorageKey,
      memberProjects: [
        {
          environmentId: EnvironmentId.make("vps"),
          id: ProjectId.make("mono-vps"),
          workspaceRoot: "/projects/mono",
          physicalProjectKey: vpsStorageKey,
          repositoryIdentity: repoIdentity,
        },
      ],
      otherStorageKeys: new Set([localStorageKey]),
    });
    const peers = [
      { storageKey: localStorageKey, lookupKeys: localLookup },
      { storageKey: vpsStorageKey, lookupKeys: vpsLookup },
    ];

    const initial: SidebarProjectSectionsConfig = {
      sections: [
        { id: "work", name: "Work", parentId: null, order: 0 },
        { id: "personal", name: "Personal", parentId: null, order: 1 },
      ],
      projectSectionByKey: {
        "github.com/org/mono": "work",
      },
    };
    expect(resolveProjectSectionId(initial, localLookup)).toBe("work");
    expect(resolveProjectSectionId(initial, vpsLookup)).toBe("work");

    // Moving only local to Personal preserves vps in Work and clears the shared repo key.
    const movedToPersonal = assignProjectToSidebarSection(
      initial,
      localStorageKey,
      "personal",
      localLookup,
      peers,
    );
    expect(movedToPersonal.projectSectionByKey).toEqual({
      [localStorageKey]: "personal",
      [vpsStorageKey]: "work",
    });
    expect(resolveProjectSectionId(movedToPersonal, localLookup)).toBe("personal");
    expect(resolveProjectSectionId(movedToPersonal, vpsLookup)).toBe("work");

    // Moving only local to top level also preserves vps in Work.
    const movedToTop = assignProjectToSidebarSection(
      initial,
      localStorageKey,
      null,
      localLookup,
      peers,
    );
    expect(movedToTop.projectSectionByKey).toEqual({
      [vpsStorageKey]: "work",
    });
    expect(resolveProjectSectionId(movedToTop, localLookup)).toBeNull();
    expect(resolveProjectSectionId(movedToTop, vpsLookup)).toBe("work");
  });
});
