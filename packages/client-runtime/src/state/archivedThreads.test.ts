import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  OrchestrationV2ArchivedShellSnapshot,
  OrchestrationV2ArchivedThreadsCursor,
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
  // Newest first, two threads to a page, whatever the client asks for.
  const archive = Array.from({ length: 5 }, (_, index) => ThreadId.make(`thread-${index}`));
  const cursor = (index: number): OrchestrationV2ArchivedThreadsCursor => ({
    archivedAt: `2026-01-0${9 - index}T00:00:00.000Z`,
    threadId: archive[index]!,
  });
  const makeLoad = (options: { readonly pages: boolean; readonly failsAt?: number }) => {
    const shown: Array<OrchestrationV2ArchivedShellSnapshot> = [];
    const starts: Array<number> = [];
    const load = (previous: Option.Option<OrchestrationV2ArchivedShellSnapshot>) =>
      loadArchivedThreads(
        ({ before }) =>
          Effect.suspend(() => {
            const start = before === undefined ? 0 : archive.indexOf(before.threadId) + 1;
            starts.push(start);
            if (start === options.failsAt) return Effect.fail("lost");
            const end = options.pages ? start + 2 : archive.length;
            return Effect.succeed<OrchestrationV2ArchivedShellSnapshot>({
              schemaVersion: 1,
              snapshotSequence: 1,
              projects: start === 0 ? [v2Project] : [],
              threads: archive.slice(start, end).map((id) => ({ ...v2ThreadShell, id })),
              ...(end < archive.length ? { older: cursor(end - 1) } : {}),
            });
          }),
        (page) => Effect.sync(() => void shown.push(page)),
        previous,
      );
    return { shown, starts, load };
  };
  const ids = (snapshot: OrchestrationV2ArchivedShellSnapshot) =>
    snapshot.threads.map((thread) => thread.id);

  it.effect(
    "shows the first page while it reads the rest, and answers with the whole archive",
    () =>
      Effect.gen(function* () {
        const { shown, starts, load } = makeLoad({ pages: true });
        const result = yield* load(Option.none());
        expect(starts).toEqual([0, 2, 4]);
        expect(shown.map(ids)).toEqual([archive.slice(0, 2)]);
        expect(shown[0]?.older).toEqual(cursor(1));
        expect(ids(result)).toEqual(archive);
        expect(result.projects).toEqual([v2Project]);
        // Its absence tells readers that nothing is missing.
        expect(result).not.toHaveProperty("older");

        // A refresh must not shrink the list on screen to its first page.
        yield* load(Option.some(result));
        expect(shown).toHaveLength(1);
      }),
  );

  it.effect("takes the whole archive in one read from a server without paging", () =>
    Effect.gen(function* () {
      const { shown, starts, load } = makeLoad({ pages: false });
      expect(ids(yield* load(Option.none()))).toEqual(archive);
      expect(starts).toEqual([0]);
      expect(shown).toEqual([]);
    }),
  );

  it.effect("fails instead of passing off part of the archive as all of it", () =>
    Effect.gen(function* () {
      const { shown, load } = makeLoad({ pages: true, failsAt: 4 });
      expect(yield* Effect.flip(load(Option.none()))).toBe("lost");
      expect(shown.map(ids)).toEqual([archive.slice(0, 2)]);
    }),
  );
});
