import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { describe, expect, it } from "vite-plus/test";

import { editedThreadGroup, groupDraft, threadGroupEdits } from "../threadGroupEditor.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import {
  adjacentGroupMembers,
  buildNewSubgroup,
  buildThreadGroupDissolveChanges,
  buildThreadGroupEditChanges,
  canonicalThreadGroupForest,
  canReparentThreadGroup,
  createListedThreadGroupsCache,
  createThreadGroupDestinationsCache,
  currentThreadGroup,
  listedThreadGroups,
  pinnedThreadsByGroup,
  searchableThreadGroups,
  threadGroupAllMembers,
  threadGroupBreadcrumb,
  threadGroupDestinations,
  threadGroupEditTargets,
  threadGroupIcons,
  threadGroupSearch,
} from "./threadGroups.ts";

const bugIcon = { kind: "lucide", name: "bug", color: "red" } as const;
const starIcon = { kind: "lucide", name: "star", color: "amber" } as const;
const rocketIcon = { kind: "lucide", name: "rocket", color: "blue" } as const;

type FakeThread = {
  readonly id: string;
  readonly group: ThreadGroup | null;
  readonly archivedAt: string | null;
  readonly settledOverride: "settled" | "active" | null;
  readonly pinnedAt: string | null;
};

const makeThread = (
  id: string,
  group: ThreadGroup | null,
  overrides: Partial<Omit<FakeThread, "id" | "group">> = {},
): FakeThread => ({
  id,
  group,
  archivedAt: null,
  settledOverride: null,
  pinnedAt: null,
  ...overrides,
});

describe("threadGroupDestinations", () => {
  it("offers a new thread only where one can start, and names machines when they differ", () => {
    const local = EnvironmentId.make("local");
    const remote = EnvironmentId.make("remote");
    const offline = EnvironmentId.make("offline");
    const web = ProjectId.make("web");
    const destinations = (members: ReadonlyArray<readonly [EnvironmentId, string]>) =>
      threadGroupDestinations({
        members: members.map(([environmentId, projectId]) => ({
          environmentId,
          projectId: ProjectId.make(projectId),
        })),
        // The offline machine and the archived project take no new thread.
        projectLabel: ({ environmentId, projectId }) =>
          environmentId === offline || projectId === "archived" ? null : `Project ${projectId}`,
        environmentLabel: (environmentId) => `Machine ${environmentId}`,
      });

    // One place to start: the menu item opens its draft with no submenu.
    expect(
      destinations([
        [local, "web"],
        [local, "web"],
        [offline, "web"],
        [local, "archived"],
      ]),
    ).toEqual([
      {
        projectRef: { environmentId: local, projectId: web },
        projectLabel: "Project web",
        environmentLabel: null,
      },
    ]);
    expect(
      destinations([
        [local, "web"],
        [remote, "web"],
      ]).map((destination) => `${destination.projectLabel} on ${destination.environmentLabel}`),
    ).toEqual(["Project web on Machine local", "Project web on Machine remote"]);
  });

  it("keeps a group's destinations while they stay the same", () => {
    const local = EnvironmentId.make("local");
    const member = (groupId: string, projectId: string, archivedAt: string | null = null) => ({
      group: { id: groupId, name: groupId },
      archivedAt,
      environmentId: local,
      projectId: ProjectId.make(projectId),
    });
    const read = createThreadGroupDestinationsCache();
    const options = {
      projectLabel: ({ projectId }: { projectId: string }) => `Project ${projectId}`,
      environmentLabel: () => null,
    };
    const first = read({ ...options, threads: [member("A", "web"), member("B", "api")] });
    // A new member in an existing project, and a change to another group, keep A's array.
    const second = read({
      ...options,
      threads: [member("A", "web"), member("A", "web"), member("B", "docs")],
    });
    expect(second("A")).toBe(first("A"));
    expect(second("B").map((destination) => destination.projectLabel)).toEqual(["Project docs"]);
    // Archived members offer no destination.
    expect(read({ ...options, threads: [member("A", "web", "2026-01-01")] })("A")).toEqual([]);
  });
});

describe("nested thread groups forest", () => {
  const groupA: ThreadGroup = { id: "a", name: "A", icon: bugIcon };
  const groupB = buildNewSubgroup(groupA, { id: "b", name: "B", icon: starIcon });
  const groupC = buildNewSubgroup(groupB, { id: "c", name: "C" });
  const groupD = buildNewSubgroup(groupC, { id: "d", name: "D", icon: rocketIcon });

  it("builds 1-level, 2-level, and 4-level forests including parent-only intermediate groups", () => {
    const flat: ThreadGroup = { id: "flat", name: "Flat" };
    const twoLevelParent: ThreadGroup = { id: "p", name: "Parent" };
    const twoLevelChild = buildNewSubgroup(twoLevelParent, { id: "ch", name: "Child" });

    // Only D has a direct thread; A, B, and C are intermediate parent-only groups.
    const threads = [
      makeThread("t-flat", flat),
      makeThread("t-two", twoLevelChild),
      makeThread("t-four", groupD),
    ];

    const forest = canonicalThreadGroupForest(threads);

    expect(forest.get("flat")).toEqual({
      group: flat,
      id: "flat",
      name: "Flat",
      icon: undefined,
      parentId: null,
      parents: [],
      depth: 0,
      childIds: [],
      breadcrumb: "Flat",
    });

    expect(forest.get("p")).toMatchObject({
      parentId: null,
      depth: 0,
      childIds: ["ch"],
      breadcrumb: "Parent",
    });
    expect(forest.get("ch")).toMatchObject({
      parentId: "p",
      depth: 1,
      childIds: [],
      breadcrumb: "Parent / Child",
    });

    expect(forest.get("a")).toMatchObject({
      id: "a",
      name: "A",
      icon: bugIcon,
      parentId: null,
      parents: [],
      depth: 0,
      childIds: ["b"],
      breadcrumb: "A",
    });
    expect(forest.get("b")).toMatchObject({
      id: "b",
      name: "B",
      icon: starIcon,
      parentId: "a",
      depth: 1,
      childIds: ["c"],
      breadcrumb: "A / B",
    });
    expect(forest.get("c")).toMatchObject({
      id: "c",
      name: "C",
      icon: undefined,
      parentId: "b",
      depth: 2,
      childIds: ["d"],
      breadcrumb: "A / B / C",
    });
    expect(forest.get("d")).toMatchObject({
      id: "d",
      name: "D",
      icon: rocketIcon,
      parentId: "c",
      depth: 3,
      childIds: [],
      breadcrumb: "A / B / C / D",
    });
    expect(threadGroupBreadcrumb(groupD)).toBe("A / B / C / D");
    expect(threadGroupAllMembers(threads, "a").map((t) => t.id)).toEqual(["t-four"]);
    expect(threadGroupAllMembers(threads, "b").map((t) => t.id)).toEqual(["t-four"]);
    expect(currentThreadGroup({ id: "b", name: "Stale B" }, threads)).toEqual(groupB);
    expect(currentThreadGroup({ id: "missing", name: "Fresh", parents: [] }, threads)).toEqual({
      id: "missing",
      name: "Fresh",
    });
  });

  it("handles malformed self-cycles and cross-thread cycles safely", () => {
    const selfCycle: ThreadGroup = {
      id: "self",
      name: "Self",
      icon: bugIcon,
      parents: [{ id: "self", name: "Self" }],
    };
    const crossA: ThreadGroup = {
      id: "x",
      name: "X",
      parents: [{ id: "y", name: "Y" }],
    };
    const crossB: ThreadGroup = {
      id: "y",
      name: "Y",
      parents: [{ id: "x", name: "X" }],
    };

    const forest = canonicalThreadGroupForest([
      makeThread("t-self", selfCycle),
      makeThread("t-x", crossA),
      makeThread("t-y", crossB),
    ]);

    expect(forest.get("self")).toMatchObject({
      parentId: null,
      parents: [],
      depth: 0,
      icon: bugIcon,
    });
    expect(forest.get("x")!.depth + forest.get("y")!.depth).toBe(1);
    expect(
      canReparentThreadGroup(forest, "x", "y") || canReparentThreadGroup(forest, "y", "x"),
    ).toBe(true);
  });

  it("collects ancestor icons while ignoring archived threads", () => {
    const threads = [
      makeThread(
        "archived",
        { id: "a", name: "A", icon: rocketIcon },
        { archivedAt: "2026-01-01" },
      ),
      makeThread("deep", groupD),
    ];
    const icons = threadGroupIcons(threads);
    expect(icons.get("a")).toEqual(bugIcon);
    expect(icons.get("b")).toEqual(starIcon);
    expect(icons.get("c")).toBeUndefined();
    expect(icons.get("d")).toEqual(rocketIcon);
  });
});

describe("adjacentGroupMembers with nested forest", () => {
  const rootA: ThreadGroup = { id: "a", name: "A" };
  const subB = buildNewSubgroup(rootA, { id: "b", name: "B" });
  const subC = buildNewSubgroup(subB, { id: "c", name: "C" });
  const subE = buildNewSubgroup(rootA, { id: "e", name: "E" });
  const rootX: ThreadGroup = { id: "x", name: "X" };

  it("clusters interleaved direct threads and deep subgroups contiguously for groupsFirst false and true", () => {
    const threads = [
      makeThread("u0", null),
      makeThread("c1", subC),
      makeThread("u1", null),
      makeThread("a1", rootA),
      makeThread("x1", rootX),
      makeThread("b1", subB),
      makeThread("e1", subE),
      makeThread("c2", subC),
      makeThread("a2", rootA),
      makeThread("x2", rootX),
    ];

    // Root A enters at rank 1 (c1). Inside A: B (rank 1) -> a1 (rank 3) -> E (rank 6) -> a2 (rank 8).
    // Inside B: C (rank 1: c1, c2) -> b1 (rank 5).
    expect(adjacentGroupMembers(threads, false).map((t) => t.id)).toEqual([
      "u0",
      "c1",
      "c2",
      "b1",
      "a1",
      "e1",
      "a2",
      "u1",
      "x1",
      "x2",
    ]);

    expect(adjacentGroupMembers(threads, true).map((t) => t.id)).toEqual([
      "c1",
      "c2",
      "b1",
      "a1",
      "e1",
      "a2",
      "x1",
      "x2",
      "u0",
      "u1",
    ]);
  });

  it("keeps parent-only intermediate subtrees contiguous", () => {
    const parentOnly: ThreadGroup = { id: "root", name: "Root" };
    const left = buildNewSubgroup(parentOnly, { id: "left", name: "Left" });
    const right = buildNewSubgroup(parentOnly, { id: "right", name: "Right" });
    const threads = [
      makeThread("l1", left),
      makeThread("u1", null),
      makeThread("r1", right),
      makeThread("l2", left),
    ];

    expect(adjacentGroupMembers(threads, false).map((t) => t.id)).toEqual(["l1", "l2", "r1", "u1"]);
  });
});

describe("canReparentThreadGroup", () => {
  const groupA: ThreadGroup = { id: "a", name: "A" };
  const groupB = buildNewSubgroup(groupA, { id: "b", name: "B" });
  const groupC = buildNewSubgroup(groupB, { id: "c", name: "C" });
  const groupD = buildNewSubgroup(groupC, { id: "d", name: "D" });
  const other: ThreadGroup = { id: "other", name: "Other" };
  const forest = canonicalThreadGroupForest([
    makeThread("t-d", groupD),
    makeThread("t-other", other),
  ]);

  it("allows top-level, unrelated parents, and ancestor promotion while blocking cycles", () => {
    expect(canReparentThreadGroup(forest, "a", null)).toBe(true);
    expect(canReparentThreadGroup(forest, "d", null)).toBe(true);
    expect(canReparentThreadGroup(forest, "a", "other")).toBe(true);
    expect(canReparentThreadGroup(forest, "d", "a")).toBe(true);

    // Self, direct child, and deep grandchild must all be rejected.
    expect(canReparentThreadGroup(forest, "a", "a")).toBe(false);
    expect(canReparentThreadGroup(forest, "a", "b")).toBe(false);
    expect(canReparentThreadGroup(forest, "a", "c")).toBe(false);
    expect(canReparentThreadGroup(forest, "a", "d")).toBe(false);
    expect(canReparentThreadGroup(forest, "b", "d")).toBe(false);
  });
});

describe("buildThreadGroupEditChanges", () => {
  const groupA: ThreadGroup = { id: "a", name: "A", icon: bugIcon };
  const groupB = buildNewSubgroup(groupA, { id: "b", name: "B" });
  const groupC = buildNewSubgroup(groupB, { id: "c", name: "C" });
  const groupD = buildNewSubgroup(groupC, { id: "d", name: "D" });
  const targetRoot: ThreadGroup = { id: "z", name: "Z", icon: rocketIcon };
  const targetChild = buildNewSubgroup(targetRoot, { id: "z1", name: "Z1" });

  const threads = [
    makeThread("t-a", groupA),
    makeThread("t-b", groupB),
    makeThread("t-d", groupD),
    makeThread("t-z1", targetChild),
    makeThread("t-archived", groupB, { archivedAt: "2026-01-01" }),
  ];

  it("propagates rename and icon changes across direct and deep descendant threads", () => {
    const changes = buildThreadGroupEditChanges(threads, "b", {
      name: "B Renamed",
      icon: starIcon,
    });

    expect(changes.map((c) => c.thread.id)).toEqual(["t-b", "t-d"]);
    expect(changes[0]!.group).toEqual({
      id: "b",
      name: "B Renamed",
      icon: starIcon,
      parents: [{ id: "a", name: "A", icon: bugIcon }],
    });
    expect(changes[1]!.group).toEqual({
      id: "d",
      name: "D",
      parents: [
        { id: "a", name: "A", icon: bugIcon },
        { id: "b", name: "B Renamed", icon: starIcon },
        { id: "c", name: "C" },
      ],
    });
  });

  it("re-parents deeper and promotes to top-level while updating every descendant path", () => {
    const nestedDeeper = buildThreadGroupEditChanges(threads, "b", {
      name: "B",
      icon: undefined,
      parentGroup: targetChild,
    });
    expect(nestedDeeper.map((c) => [c.thread.id, threadGroupBreadcrumb(c.group)])).toEqual([
      ["t-b", "Z / Z1 / B"],
      ["t-d", "Z / Z1 / B / C / D"],
    ]);

    const promoted = buildThreadGroupEditChanges(threads, "b", {
      name: "B Root",
      icon: starIcon,
      parentGroup: null,
    });
    expect(promoted.map((c) => c.thread.id)).toEqual(["t-b", "t-d"]);
    expect(promoted[0]!.group).toEqual({ id: "b", name: "B Root", icon: starIcon });
    expect(promoted[1]!.group).toEqual({
      id: "d",
      name: "D",
      parents: [
        { id: "b", name: "B Root", icon: starIcon },
        { id: "c", name: "C" },
      ],
    });
  });

  it("rejects cyclic re-parenting and filters out no-op edits", () => {
    expect(
      buildThreadGroupEditChanges(threads, "a", {
        name: "A",
        icon: bugIcon,
        parentGroup: groupD,
      }),
    ).toEqual([]);
    expect(
      buildThreadGroupEditChanges(threads, "a", {
        name: "A",
        icon: bugIcon,
      }),
    ).toEqual([]);
  });
});

describe("buildThreadGroupDissolveChanges", () => {
  const groupA: ThreadGroup = { id: "a", name: "A", icon: bugIcon };
  const groupB = buildNewSubgroup(groupA, { id: "b", name: "B", icon: starIcon });
  const groupC = buildNewSubgroup(groupB, { id: "c", name: "C" });
  const groupD = buildNewSubgroup(groupC, { id: "d", name: "D" });

  const threads = [
    makeThread("t-a", groupA),
    makeThread("t-b", groupB),
    makeThread("t-c", groupC),
    makeThread("t-d", groupD),
    makeThread("t-archived", groupB, { archivedAt: "2026-01-01" }),
  ];

  it("dissolves a top-level parent by ungrouping direct members and promoting child subgroups", () => {
    const changes = buildThreadGroupDissolveChanges(threads, "a");
    expect(changes.map((c) => [c.thread.id, c.group])).toEqual([
      ["t-a", null],
      ["t-b", { id: "b", name: "B", icon: starIcon }],
      ["t-c", { id: "c", name: "C", parents: [{ id: "b", name: "B", icon: starIcon }] }],
      [
        "t-d",
        {
          id: "d",
          name: "D",
          parents: [
            { id: "b", name: "B", icon: starIcon },
            { id: "c", name: "C" },
          ],
        },
      ],
    ]);
  });

  it("dissolves an intermediate subgroup by promoting direct members to its parent and preserving deeper subgroups", () => {
    const changes = buildThreadGroupDissolveChanges(threads, "b");
    expect(changes.map((c) => [c.thread.id, c.group])).toEqual([
      ["t-b", { id: "a", name: "A", icon: bugIcon }],
      ["t-c", { id: "c", name: "C", parents: [{ id: "a", name: "A", icon: bugIcon }] }],
      [
        "t-d",
        {
          id: "d",
          name: "D",
          parents: [
            { id: "a", name: "A", icon: bugIcon },
            { id: "c", name: "C" },
          ],
        },
      ],
    ]);
  });
});

describe("pinnedThreadsByGroup, listedThreadGroups cache, breadcrumb search, and editor", () => {
  const root: ThreadGroup = { id: "money", name: "Fatih Emergency Money", icon: bugIcon };
  const mid = buildNewSubgroup(root, { id: "funnel", name: "Funneling" });
  const leaf = buildNewSubgroup(mid, { id: "warm", name: "Warm" });
  const cafe = buildNewSubgroup({ id: "cafe", name: "Café" }, { id: "leads", name: "Leads" });

  it("indexes pinned threads under every group id in their ancestor path", () => {
    const pinnedLeaf = makeThread("p1", leaf, { pinnedAt: "2026-06-01T00:00:00.000Z" });
    const archivedPinned = makeThread("p2", leaf, {
      pinnedAt: "2026-06-01T00:00:00.000Z",
      archivedAt: "2026-06-01T01:00:00.000Z",
    });
    const unpinned = makeThread("u1", leaf);

    const byGroup = pinnedThreadsByGroup([pinnedLeaf, archivedPinned, unpinned]);
    expect(byGroup.get("money")?.map((t) => t.id)).toEqual(["p1"]);
    expect(byGroup.get("funnel")?.map((t) => t.id)).toEqual(["p1"]);
    expect(byGroup.get("warm")?.map((t) => t.id)).toEqual(["p1"]);
    expect(
      threadGroupEditTargets([pinnedLeaf, archivedPinned, unpinned], "money").map((t) => t.id),
    ).toEqual(["p1", "u1"]);
  });

  it("lists active parent-only groups sorted by breadcrumb and invalidates cache when parents change", () => {
    const read = createListedThreadGroupsCache();
    const initialThreads = [
      makeThread("t1", leaf),
      makeThread("t-settled", cafe, { settledOverride: "settled" }),
    ];

    const first = read(initialThreads);
    expect(first.map(threadGroupBreadcrumb)).toEqual([
      "Fatih Emergency Money",
      "Fatih Emergency Money / Funneling",
      "Fatih Emergency Money / Funneling / Warm",
    ]);
    expect(listedThreadGroups(initialThreads)).toEqual(first);

    // Same hierarchy keeps the exact array identity.
    expect(read([...initialThreads])).toBe(first);

    // Re-parenting Warm directly under root invalidates the cache.
    const movedLeaf = buildNewSubgroup(root, { id: "warm", name: "Warm" });
    const second = read([makeThread("t1", movedLeaf)]);
    expect(second).not.toBe(first);
    expect(second.map(threadGroupBreadcrumb)).toEqual([
      "Fatih Emergency Money",
      "Fatih Emergency Money / Warm",
    ]);
  });

  it("searches both group names and full breadcrumbs with case-insensitive accent folding", () => {
    const searchable = searchableThreadGroups([root, mid, leaf, cafe]);
    expect(searchable.filter(threadGroupSearch("funneling / warm")).map((g) => g.group.id)).toEqual(
      ["warm"],
    );
    expect(searchable.filter(threadGroupSearch("emergency")).map((g) => g.group.id)).toEqual([
      "money",
      "funnel",
      "warm",
    ]);
    expect(searchable.filter(threadGroupSearch("cafe")).map((g) => g.group.id)).toEqual(["leads"]);
    expect(searchable.filter(threadGroupSearch("warm")).map((g) => g.group.id)).toEqual(["warm"]);
  });

  it("preserves group.parents in threadGroupEditor drafts and propagates edits to descendants", () => {
    const [sampleA, sampleB] = previewThreads({
      environmentId: EnvironmentId.make("environment-1"),
      providerInstanceId: ProviderInstanceId.make("codex"),
      now: Date.parse("2026-06-02T00:00:00.000Z"),
      random: null,
    }).map((sample) => ({ ...sample.thread, pinnedAt: null, settledOverride: null }));

    const threads = [
      { ...sampleA!, id: ThreadId.make("mid-thread"), group: mid },
      { ...sampleB!, id: ThreadId.make("leaf-thread"), group: leaf },
    ];
    const draft = groupDraft(mid, threads);
    expect(editedThreadGroup({ ...draft, name: "Funneling v2" })).toEqual({
      id: "funnel",
      name: "Funneling v2",
      parents: [{ id: "money", name: "Fatih Emergency Money", icon: bugIcon }],
    });

    const edits = threadGroupEdits(
      { ...draft, name: "Funneling v2", iconName: "star", color: "amber" },
      threads,
    );
    expect(edits.map((e) => [e.thread.id, e.group])).toEqual([
      [
        "mid-thread",
        {
          id: "funnel",
          name: "Funneling v2",
          icon: starIcon,
          parents: [{ id: "money", name: "Fatih Emergency Money", icon: bugIcon }],
        },
      ],
      [
        "leaf-thread",
        {
          id: "warm",
          name: "Warm",
          parents: [
            { id: "money", name: "Fatih Emergency Money", icon: bugIcon },
            { id: "funnel", name: "Funneling v2", icon: starIcon },
          ],
        },
      ],
    ]);
  });
});
