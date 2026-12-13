import {
  EnvironmentId,
  type OrchestrationV2ArchivedShellSnapshot,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  createArchivedThreadSearchMatcher,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "./archivedThreads.ts";
import { v2Project, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const searchThread = { title: "Fix notifications", branch: "fix/wayland-focus" };
const searchProject = { title: "T3 Code", workspaceRoot: "/home/nico/projects/t3code" };

it.each(["NOTIFICATIONS", "wayland", "T3 Code", "/home/nico", "Laptop"])(
  "finds archived threads by metadata: %s",
  (query) => {
    expect(
      createArchivedThreadSearchMatcher(`  ${query}  `)(searchThread, searchProject, "Laptop"),
    ).toBe(true);
  },
);

it("matches all archived threads for an empty or whitespace-only search", () => {
  for (const query of ["", "  "]) {
    expect(
      createArchivedThreadSearchMatcher(query)(
        { ...searchThread, branch: null },
        searchProject,
        null,
      ),
    ).toBe(true);
  }
});

it("excludes nonmatching threads and accepts missing branch and environment labels", () => {
  const matchesSearch = createArchivedThreadSearchMatcher("wayland");
  expect(matchesSearch({ ...searchThread, branch: null }, searchProject, null)).toBe(false);
  expect(matchesSearch(searchThread, searchProject, null)).toBe(true);
  expect(
    createArchivedThreadSearchMatcher("unrelated")(searchThread, searchProject, "Laptop"),
  ).toBe(false);
});

describe("archived delegated tasks follow their parent on another machine", () => {
  const parentEnvironmentId = EnvironmentId.make("env-parent");
  const taskEnvironmentId = EnvironmentId.make("env-task");
  const parentId = ThreadId.make("thread-parent");
  const page = (
    threads: OrchestrationV2ArchivedShellSnapshot["threads"],
  ): OrchestrationV2ArchivedShellSnapshot => ({
    schemaVersion: 1,
    snapshotSequence: 1,
    projects: [v2Project],
    threads,
  });
  const taskPage = page([
    {
      ...v2ThreadShell,
      id: ThreadId.make("thread-task"),
      delegatedFrom: { environmentId: parentEnvironmentId, threadId: parentId, title: "p" },
    },
  ]);
  const archivedTaggedParent = page([{ ...v2ThreadShell, id: parentId, tags: ["private"] }]);

  it.each([
    { name: "archived tagged parent", parentPage: archivedTaggedParent, live: false, tasks: 0 },
    { name: "live visible parent", parentPage: page([]), live: true, tasks: 1 },
    { name: "parent page not loaded yet", parentPage: null, live: false, tasks: 0 },
    { name: "archive scoped to the task's machine", parentPage: undefined, live: false, tasks: 0 },
    {
      name: "only a third machine hides tags",
      parentPage: page([]),
      live: false,
      tasks: 0,
      parentTags: null,
    },
  ])("$name", ({ parentPage, live, tasks, parentTags = ["private"] }) => {
    const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
      getSnapshotAtom: (environmentId) =>
        Atom.make(
          environmentId === taskEnvironmentId
            ? AsyncResult.success(taskPage)
            : parentPage === null || parentPage === undefined
              ? AsyncResult.initial<OrchestrationV2ArchivedShellSnapshot, Error>(true)
              : AsyncResult.success(parentPage),
        ),
      hiddenThreadTagsAtom: (environmentId) =>
        Atom.make(environmentId === parentEnvironmentId ? parentTags : null),
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> =>
        live ? [{ environmentId: parentEnvironmentId, threadId: parentId }] : [],
      ),
      // The parent's machine hides tags; a scoped archive learns that only from this flag.
      anyEnvironmentHidingAtom: Atom.make(true),
      labelPrefix: "test:archived-thread-snapshots",
    });
    const registry = AtomRegistry.make();
    const { snapshots } = registry.get(
      snapshotsAtom(
        makeArchivedThreadsEnvironmentKey(
          parentPage === undefined ? [taskEnvironmentId] : [parentEnvironmentId, taskEnvironmentId],
        ),
      ),
    );
    const taskSnapshot = snapshots.find((entry) => entry.environmentId === taskEnvironmentId);
    expect(taskSnapshot?.snapshot.threads.length).toBe(tasks);
    registry.dispose();
  });
});

it("drops a thread another client unarchived, keeping one with the same id on another machine", () => {
  const environmentId = EnvironmentId.make("env-a");
  const unarchivedId = ThreadId.make("thread-unarchived");
  const archivedId = ThreadId.make("thread-archived");
  const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
    getSnapshotAtom: () =>
      Atom.make(
        AsyncResult.success<OrchestrationV2ArchivedShellSnapshot>({
          schemaVersion: 1,
          snapshotSequence: 1,
          projects: [v2Project],
          threads: [
            { ...v2ThreadShell, id: unarchivedId },
            { ...v2ThreadShell, id: archivedId },
          ],
        }),
      ),
    hiddenThreadTagsAtom: () => Atom.make(null),
    hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
    liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> => [
      { environmentId, threadId: unarchivedId },
      { environmentId: EnvironmentId.make("env-b"), threadId: archivedId },
    ]),
    anyEnvironmentHidingAtom: Atom.make(false),
    labelPrefix: "test:archived-thread-snapshots",
  });
  const registry = AtomRegistry.make();
  const { snapshots } = registry.get(
    snapshotsAtom(makeArchivedThreadsEnvironmentKey([environmentId])),
  );
  expect(snapshots[0]?.snapshot.threads.map((thread) => thread.id)).toEqual([archivedId]);
  registry.dispose();
});
