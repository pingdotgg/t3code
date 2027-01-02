import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { mSource } from "gt-i18n";
import { describe, expect, it } from "vite-plus/test";

import {
  editedThreadGroup,
  groupDraft,
  resolveThreadGroupEdits,
  threadGroupEdits,
} from "../threadGroupEditor.ts";
import { previewThreads } from "../threadRowPreviewThreads.ts";
import { groupThreadsForNewCaptain, moveThreadsWithOneUndo } from "./captain.ts";
import type { EnvironmentThreadShell } from "./models.ts";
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
  const root: ThreadGroup = { id: "platform", name: "Platform", icon: bugIcon };
  const mid = buildNewSubgroup(root, { id: "backend", name: "Backend" });
  const leaf = buildNewSubgroup(mid, { id: "auth", name: "Auth" });
  const cafe = buildNewSubgroup({ id: "cafe", name: "Café" }, { id: "billing", name: "Billing" });

  it("indexes pinned threads under every group id in their ancestor path", () => {
    const pinnedLeaf = makeThread("p1", leaf, { pinnedAt: "2026-06-01T00:00:00.000Z" });
    const archivedPinned = makeThread("p2", leaf, {
      pinnedAt: "2026-06-01T00:00:00.000Z",
      archivedAt: "2026-06-01T01:00:00.000Z",
    });
    const unpinned = makeThread("u1", leaf);

    const byGroup = pinnedThreadsByGroup([pinnedLeaf, archivedPinned, unpinned]);
    expect(byGroup.get("platform")?.map((t) => t.id)).toEqual(["p1"]);
    expect(byGroup.get("backend")?.map((t) => t.id)).toEqual(["p1"]);
    expect(byGroup.get("auth")?.map((t) => t.id)).toEqual(["p1"]);
    expect(
      threadGroupEditTargets([pinnedLeaf, archivedPinned, unpinned], "platform").map((t) => t.id),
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
      "Platform",
      "Platform / Backend",
      "Platform / Backend / Auth",
    ]);
    expect(listedThreadGroups(initialThreads)).toEqual(first);

    // Same hierarchy keeps the exact array identity.
    expect(read([...initialThreads])).toBe(first);

    // Re-parenting Auth directly under root invalidates the cache.
    const movedLeaf = buildNewSubgroup(root, { id: "auth", name: "Auth" });
    const second = read([makeThread("t1", movedLeaf)]);
    expect(second).not.toBe(first);
    expect(second.map(threadGroupBreadcrumb)).toEqual(["Platform", "Platform / Auth"]);
  });

  it("searches both group names and full breadcrumbs with case-insensitive accent folding", () => {
    const searchable = searchableThreadGroups([root, mid, leaf, cafe]);
    expect(searchable.filter(threadGroupSearch("backend / auth")).map((g) => g.group.id)).toEqual([
      "auth",
    ]);
    expect(searchable.filter(threadGroupSearch("platform")).map((g) => g.group.id)).toEqual([
      "platform",
      "backend",
      "auth",
    ]);
    expect(searchable.filter(threadGroupSearch("cafe")).map((g) => g.group.id)).toEqual([
      "billing",
    ]);
    expect(searchable.filter(threadGroupSearch("auth")).map((g) => g.group.id)).toEqual(["auth"]);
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
    expect(editedThreadGroup({ ...draft, name: "Backend v2" })).toEqual({
      id: "backend",
      name: "Backend v2",
      parents: [{ id: "platform", name: "Platform", icon: bugIcon }],
    });

    const edits = threadGroupEdits(
      { ...draft, name: "Backend v2", iconName: "star", color: "amber" },
      threads,
    );
    expect(edits.map((e) => [e.thread.id, e.group])).toEqual([
      [
        "mid-thread",
        {
          id: "backend",
          name: "Backend v2",
          icon: starIcon,
          parents: [{ id: "platform", name: "Platform", icon: bugIcon }],
        },
      ],
      [
        "leaf-thread",
        {
          id: "auth",
          name: "Auth",
          parents: [
            { id: "platform", name: "Platform", icon: bugIcon },
            { id: "backend", name: "Backend v2", icon: starIcon },
          ],
        },
      ],
    ]);

    // Stale/dissolved or cyclic selected parent returns a distinct invalid-parent rejection.
    const reparentDraft = { ...groupDraft(leaf, threads), parentGroup: root };
    const withoutRoot = threads.map((thread) =>
      thread.group?.id === "backend"
        ? { ...thread, group: { id: "backend", name: "Backend" } }
        : {
            ...thread,
            group: { id: "auth", name: "Auth", parents: [{ id: "backend", name: "Backend" }] },
          },
    );
    expect(resolveThreadGroupEdits(reparentDraft, withoutRoot)).toEqual({
      ok: false,
      reason: "invalid-parent",
    });
  });

  it("uses canonical forest ancestry for destinations, pins, new subgroup drafts, and archived dissolves", () => {
    const local = EnvironmentId.make("local");
    const projA = ProjectId.make("proj-a");
    const projB = ProjectId.make("proj-b");
    const groupC: ThreadGroup = { id: "c", name: "C" };
    const groupB: ThreadGroup = { id: "b", name: "B", parents: [{ id: "c", name: "C" }] };
    // A only stores immediate parent B (missing transitive ancestor C); canonical forest links A -> B -> C.
    const groupAStale: ThreadGroup = { id: "a", name: "A", parents: [{ id: "b", name: "B" }] };

    const tA = {
      ...makeThread("tA", groupAStale, { pinnedAt: "2026-06-01T00:00:00.000Z" }),
      environmentId: local,
      projectId: projA,
    };
    const tB = {
      ...makeThread("tB", groupB, { pinnedAt: "2026-06-01T00:00:00.000Z" }),
      environmentId: local,
      projectId: projB,
    };

    // Transitive descendant membership includes A under C.
    expect(threadGroupAllMembers([tA, tB], "c").map((t) => t.id)).toEqual(["tA", "tB"]);

    // Destinations cache includes A's project under C.
    const cache = createThreadGroupDestinationsCache();
    const read = cache({
      threads: [tA, tB],
      projectLabel: ({ projectId }) => `Project ${projectId}`,
      environmentLabel: () => "Local",
    });
    expect(read("c").map((d) => d.projectRef.projectId)).toEqual([projA, projB]);

    // Pinned index includes pinned A under C.
    expect(
      pinnedThreadsByGroup([tA, tB])
        .get("c")
        ?.map((t) => t.id),
    ).toEqual(["tA", "tB"]);

    // New subgroup draft refreshes its immediate parent chain from the live forest.
    const draftD: ThreadGroup = {
      id: "d",
      name: "D",
      parents: [
        { id: "old-root", name: "Old" },
        { id: "b", name: "B" },
      ],
    };
    expect(currentThreadGroup(draftD, [tB])).toEqual({
      id: "d",
      name: "D",
      parents: [
        { id: "c", name: "C" },
        { id: "b", name: "B" },
      ],
    });

    // Dissolving B with includeArchived promotes an archived B member with a stale flat path to C.
    const archivedB = makeThread(
      "tB-archived",
      { id: "b", name: "B" },
      { archivedAt: "2026-06-01T00:00:00.000Z" },
    );
    const dissolve = buildThreadGroupDissolveChanges([tB, archivedB], "b", {
      includeArchived: true,
    });
    expect(dissolve.map((c) => [c.thread.id, c.group])).toEqual([
      ["tB", groupC],
      ["tB-archived", groupC],
    ]);
  });
});

describe("captain thread groups", () => {
  it("offers a new captain only the threads under its group heading that it can take", () => {
    const now = "2026-04-10T12:00:00.000Z";
    const member = (id: string, fields: Partial<EnvironmentThreadShell> = {}) =>
      ({
        id: ThreadId.make(id),
        environmentId: EnvironmentId.make("local"),
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
        group: { id: "launch", name: "Launch" },
        archivedAt: null,
        settledOverride: null,
        ...fields,
      }) as EnvironmentThreadShell;
    const lead = member("lead");
    const settled = member("settled", { settledOverride: "settled" });
    const threads = [
      lead,
      member("sibling"),
      settled,
      member("settled-too", { settledOverride: "settled" }),
      member("snoozed", { snoozedUntil: "2026-04-11T00:00:00.000Z" }),
      member("remote", { environmentId: EnvironmentId.make("remote") }),
      member("captain", { captain: { promotedAt: now } }),
      member("elsewhere", { group: { id: "other", name: "Other" } }),
    ];
    const offered = (thread: EnvironmentThreadShell, ...claims: string[]) =>
      groupThreadsForNewCaptain(
        thread,
        threads,
        now,
        new Set(claims.map((id) => EnvironmentId.make(id))),
      ).map(({ id }) => id);
    expect(offered(lead)).toEqual(["sibling"]);
    expect(offered(settled)).toEqual([]);
    // Another machine's threads come along once both can hand one over.
    expect(offered(lead, "local")).toEqual(["sibling"]);
    expect(offered(lead, "local", "remote")).toEqual(["sibling", "remote"]);
  });

  it("undoes every thread of a group that moved to a captain, and alerts once", async () => {
    const environmentId = EnvironmentId.make("local");
    const refs = ["a", "b", "c", "d"].map((id) => ({ environmentId, threadId: ThreadId.make(id) }));
    const sent: string[] = [];
    const alerts: string[] = [];
    let undo = async () => {};
    await moveThreadsWithOneUndo(
      refs,
      { to: { environmentId, threadId: ThreadId.make("captain") } },
      {
        moves: {
          assign: async ({ threadId }, move) => {
            if (threadId === "c" || threadId === "d") {
              return AsyncResult.failure(Cause.fail(new Error("refused")));
            }
            sent.push(`${"to" in move ? "to" : "from"} ${threadId}`);
            return AsyncResult.success(undefined);
          },
          moveLinked: () => Promise.reject(new Error("all on one machine")),
          offerLink: () => Promise.reject(new Error("all on one machine")),
        },
        alert: (_title, message) => alerts.push(message),
        showUndo: (notice) => {
          undo = async () => {
            notice.claim.finish();
            await notice.undo();
          };
        },
      },
      mSource,
    );
    await undo();
    expect(sent).toEqual(["to a", "to b", "from a", "from b"]);
    expect(alerts).toEqual(["refused"]);
  });
});
