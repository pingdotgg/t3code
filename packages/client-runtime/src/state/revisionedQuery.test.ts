import { VcsStatusResult } from "@t3tools/contracts/git";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { revisionedQuery, workingTreeStatusRevision } from "./revisionedQuery.ts";

const decodeStatus = Schema.decodeSync(VcsStatusResult);
const status = (insertions: number, headSha = "sha-a") =>
  decodeStatus({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName: "dev",
    headSha,
    hasWorkingTreeChanges: insertions > 0,
    workingTree: {
      rootPath: "/repo",
      files: insertions > 0 ? [{ path: "a.txt", insertions, deletions: 0 }] : [],
      insertions,
      deletions: 0,
    },
    hasUpstream: true,
    aheadCount: 0,
    behindCount: 0,
    pr: null,
  });

it("rereads the Uncommitted list when Git status reports a commit no mutation made", async () => {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  // Mobile reads the working tree without a workspace mutation id.
  const read = (current: VcsStatusResult) => {
    const detail = workingTreeStatusRevision(current);
    return registry.mount(revisionedQuery(query, null, detail === undefined ? {} : { detail }));
  };

  const dirty = read(status(1));
  await Promise.resolve();
  expect(reads).toBe(1);
  // The same status read again, as a rerender does, does not refetch.
  read(status(1));
  await Promise.resolve();
  expect(reads).toBe(1);

  read(status(0));
  await Promise.resolve();
  expect(reads).toBe(2);

  // A pull or reset moves HEAD with the same totals.
  read(status(0, "sha-b"));
  await Promise.resolve();
  expect(reads).toBe(3);
  dirty();
});
it("rereads the Uncommitted list when filesOmitted uses filesDigest at the same totals", async () => {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  const omittedStatus = (filesDigest: string) =>
    decodeStatus({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: true,
      workingTree: {
        rootPath: "/repo",
        files: [],
        filesOmitted: true,
        fileCount: 1,
        filesDigest,
        insertions: 1,
        deletions: 0,
      },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    });
  const read = (current: VcsStatusResult) => {
    const detail = workingTreeStatusRevision(current);
    return registry.mount(revisionedQuery(query, null, detail === undefined ? {} : { detail }));
  };

  const first = read(omittedStatus("digest-a"));
  await Promise.resolve();
  expect(reads).toBe(1);

  read(omittedStatus("digest-a"));
  await Promise.resolve();
  expect(reads).toBe(1);

  read(omittedStatus("digest-b"));
  await Promise.resolve();
  expect(reads).toBe(2);
  first();
});

it("rereads a query cached under several layers when its workspace changed while it was closed", async () => {
  let reads = 0;
  const cache = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  // An environment query with a refresh trigger wraps its cache twice.
  const wrap = (self: Atom.Atom<number>) =>
    Atom.transform(self, (get) => get(self), { initialValueTarget: self });
  const query = wrap(wrap(cache));
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      queueMicrotask(task);
      return () => {};
    },
  });

  registry.mount(revisionedQuery(query, "mutation-1"))();
  await Promise.resolve();
  expect(registry.getNodes().has(query)).toBe(false);
  expect(reads).toBe(1);

  registry.mount(revisionedQuery(query, "mutation-2"));
  await Promise.resolve();
  expect(reads).toBe(2);
});

it("restarts an overtaken read once, then lets it end and reads once more", async () => {
  const setup = () => {
    const reads: Array<Deferred.Deferred<string>> = [];
    const query = Atom.make(
      Effect.suspend(() => {
        const read = Deferred.makeUnsafe<string>();
        reads.push(read);
        return Deferred.await(read);
      }),
    ).pipe(Atom.keepAlive);
    return { reads, query };
  };
  // Drops an unmounted reader before the next change: only a new one compares.
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      queueMicrotask(task);
      return () => {};
    },
  });
  let release = () => {};
  const change = async (atom: Atom.Atom<unknown>) => {
    const next = registry.mount(atom);
    release();
    release = next;
    await Promise.resolve();
  };
  const end = async ({ reads, query }: ReturnType<typeof setup>, read: number) => {
    const settled = Promise.withResolvers<void>();
    const stop = registry.subscribe(query, (result) => {
      if (!result.waiting) settled.resolve();
    });
    Deferred.doneUnsafe(reads[read]!, Effect.succeed("read"));
    await settled.promise;
    await Promise.resolve();
    stop();
  };

  const diff = setup();
  const changeStatus = async (...insertions: ReadonlyArray<number>) => {
    for (const count of insertions) {
      const detail = workingTreeStatusRevision(status(count))!;
      await change(revisionedQuery(diff.query, "mutation-2", { detail }));
    }
  };
  // One change does not wait for the read it overtook.
  await change(revisionedQuery(diff.query, "mutation-1"));
  await change(revisionedQuery(diff.query, "mutation-2"));
  expect(diff.reads).toHaveLength(2);
  await changeStatus(1, 2);
  expect(diff.reads).toHaveLength(2);
  await end(diff, 1);
  expect(diff.reads).toHaveLength(3);
  // The workspace is still changing, also back to what this read started under.
  await changeStatus(1, 2);
  expect(diff.reads).toHaveLength(3);
  await end(diff, 2);
  expect(diff.reads).toHaveLength(4);
  await end(diff, 3);
  expect(diff.reads).toHaveLength(4);

  // The readers that saw the changes close: one mounted all along starts the read they are owed.
  const file = setup();
  const closeFirst = registry.mount(revisionedQuery(file.query, "thread-1"));
  await change(revisionedQuery(file.query, "thread-2"));
  await change(revisionedQuery(file.query, "thread-3"));
  release();
  release = () => {};
  await Promise.resolve();
  expect(file.reads).toHaveLength(2);
  await end(file, 1);
  expect(file.reads).toHaveLength(3);
  closeFirst();

  // A subscription is always waiting, so every change restarts it.
  const live = setup();
  for (const revision of ["mutation-1", "mutation-2", "mutation-3"]) {
    await change(revisionedQuery(live.query, revision, { subscription: true }));
  }
  expect(live.reads).toHaveLength(3);
  release();
});
