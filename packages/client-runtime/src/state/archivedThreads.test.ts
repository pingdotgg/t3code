import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ArchivedShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "vite-plus/test";

import {
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "./archivedThreads.ts";
import { v2Project, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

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

  it("uses local archived snapshots without consulting remote RPC snapshot atoms when provided", () => {
    const deletedEnvId = EnvironmentId.make("env-deleted-sandbox");
    const archivedThread = {
      ...v2ThreadShell,
      id: ThreadId.make("thread-archived-local"),
      archivedAt: v2ThreadShell.createdAt,
    };
    const localSnapshot: OrchestrationV2ArchivedShellSnapshot = {
      schemaVersion: 1,
      snapshotSequence: 9,
      projects: [v2Project],
      threads: [archivedThread],
    };

    const snapshotsAtom = createArchivedThreadSnapshotsAtomFamily<Error>({
      getSnapshotAtom: () =>
        Atom.make(
          AsyncResult.fail<Error, OrchestrationV2ArchivedShellSnapshot>(new Error("offline")),
        ),
      getLocalSnapshotAtom: (environmentId) =>
        Atom.make(environmentId === deletedEnvId ? localSnapshot : null),
      hiddenThreadTagsAtom: () => Atom.make(null),
      hiddenThreadKeysAtom: Atom.make((): ReadonlySet<string> => new Set()),
      liveThreadRefsAtom: Atom.make((): ReadonlyArray<ScopedThreadRef> => []),
      anyEnvironmentHidingAtom: Atom.make(false),
      labelPrefix: "test:local-archived-snapshots",
    });

    const registry = AtomRegistry.make();
    const state = registry.get(snapshotsAtom(makeArchivedThreadsEnvironmentKey([deletedEnvId])));
    expect(state.error).toBeNull();
    expect(state.isLoading).toBe(false);
    expect(state.snapshots).toEqual([{ environmentId: deletedEnvId, snapshot: localSnapshot }]);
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
