import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ArchivedThreadRange,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it } from "@effect/vitest";

import {
  createArchivedThreadSnapshotsAtomFamily,
  loadArchivedThreads,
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

describe("loadArchivedThreads", () => {
  // Newest first. The server answers with one thread, then in ranges of two.
  const archive = Array.from({ length: 5 }, (_, index) => ThreadId.make(`thread-${index}`));
  const place = (index: number) => ({
    archivedAt: `2026-01-0${9 - index}T00:00:00.000Z`,
    threadId: archive[index]!,
  });
  const older: ReadonlyArray<OrchestrationV2ArchivedThreadRange> = [
    { before: place(0), through: place(2) },
    { before: place(2), through: place(4) },
  ];
  const makeLoad = (options: { readonly splits: boolean; readonly failsAt?: number }) => {
    const shown: Array<OrchestrationV2ArchivedShellSnapshot> = [];
    const starts: Array<number> = [];
    const load = (previous: Option.Option<OrchestrationV2ArchivedShellSnapshot>) =>
      loadArchivedThreads(
        ({ range }) =>
          Effect.suspend(() => {
            const indexOf = (at: { readonly threadId: ThreadId }) => archive.indexOf(at.threadId);
            const start = range?.before === undefined ? 0 : indexOf(range.before) + 1;
            starts.push(start);
            if (start === options.failsAt) return Effect.fail("lost");
            const end = range ? indexOf(range.through) + 1 : options.splits ? 1 : archive.length;
            return Effect.succeed<OrchestrationV2ArchivedShellSnapshot>({
              schemaVersion: 1,
              snapshotSequence: 1,
              projects: start === 0 ? [v2Project] : [],
              threads: archive.slice(start, end).map((id) => ({ ...v2ThreadShell, id })),
              ...(range === undefined && options.splits ? { older } : {}),
            });
          }),
        (newest) => Effect.sync(() => void shown.push(newest)),
        previous,
      );
    return { shown, starts, load };
  };
  const ids = (snapshot: OrchestrationV2ArchivedShellSnapshot) =>
    snapshot.threads.map((thread) => thread.id);

  it.effect("shows the newest threads while it reads the rest, and answers with all of them", () =>
    Effect.gen(function* () {
      const { shown, starts, load } = makeLoad({ splits: true });
      const result = yield* load(Option.none());
      expect(starts).toEqual([0, 1, 3]);
      expect(shown.map(ids)).toEqual([archive.slice(0, 1)]);
      expect(shown[0]?.older).toEqual(older);
      expect(ids(result)).toEqual(archive);
      expect(result.projects).toEqual([v2Project]);
      // Its absence tells readers that nothing is missing.
      expect(result).not.toHaveProperty("older");

      // A refresh must not shrink the list on screen to its newest threads.
      yield* load(Option.some(result));
      expect(shown).toHaveLength(1);
    }),
  );

  it.effect("takes the whole archive in one read from a server that cannot split it", () =>
    Effect.gen(function* () {
      const { shown, starts, load } = makeLoad({ splits: false });
      expect(ids(yield* load(Option.none()))).toEqual(archive);
      expect(starts).toEqual([0]);
      expect(shown).toEqual([]);
    }),
  );

  it.effect("fails instead of passing off part of the archive as all of it", () =>
    Effect.gen(function* () {
      const { shown, load } = makeLoad({ splits: true, failsAt: 3 });
      expect(yield* Effect.flip(load(Option.none()))).toBe("lost");
      expect(shown.map(ids)).toEqual([archive.slice(0, 1)]);
    }),
  );
});
