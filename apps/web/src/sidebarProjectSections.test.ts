import type { SidebarProjectSectionsConfig } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  addSidebarProjectSection,
  assignProjectToSidebarSection,
  buildSidebarSectionTree,
  canMoveSidebarProjectSection,
  deleteSidebarProjectSection,
  flattenSidebarSectionTree,
  isSectionDescendantOrSelf,
  listSidebarSectionMoveTargets,
  moveSidebarProjectSection,
  normalizeSidebarProjectSections,
  reorderSidebarProjectSection,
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
});
