import { VcsStatusResult } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "vite-plus/test";

import {
  branchChangesStatusRevision,
  revisionedQuery,
  workingTreeStatusRevision,
} from "./revisionedQuery.ts";

const decodeStatus = Schema.decodeSync(VcsStatusResult);
const status = (insertions: number, path = "a.txt", refName = "dev") =>
  decodeStatus({
    isRepo: true,
    hasPrimaryRemote: true,
    isDefaultRef: false,
    refName,
    hasWorkingTreeChanges: insertions > 0,
    workingTree: {
      rootPath: "/repo",
      files: insertions > 0 ? [{ path, insertions, deletions: 0 }] : [],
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

it("rereads Branch changes when refs move at equal branch diff totals", async () => {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  const branchStatus = (overrides: {
    readonly refsRevision?: number;
    readonly aheadOfDefaultCount?: number;
    readonly aheadCount?: number;
    readonly behindCount?: number;
  }) =>
    decodeStatus({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "feature",
      hasWorkingTreeChanges: false,
      workingTree: { rootPath: "/repo", files: [], insertions: 0, deletions: 0 },
      branchChanges: { baseRef: "main", insertions: 1, deletions: 0 },
      hasUpstream: true,
      aheadCount: overrides.aheadCount ?? 1,
      behindCount: overrides.behindCount ?? 0,
      aheadOfDefaultCount: overrides.aheadOfDefaultCount ?? 1,
      ...(overrides.refsRevision === undefined ? {} : { refsRevision: overrides.refsRevision }),
      pr: null,
    });
  const read = (current: VcsStatusResult) => {
    const detail = branchChangesStatusRevision(current);
    return registry.mount(revisionedQuery(query, null, detail === undefined ? {} : { detail }));
  };

  const first = read(branchStatus({ refsRevision: 1 }));
  await Promise.resolve();
  expect(reads).toBe(1);

  read(branchStatus({ refsRevision: 1 }));
  await Promise.resolve();
  expect(reads).toBe(1);

  read(branchStatus({ refsRevision: 2 }));
  await Promise.resolve();
  expect(reads).toBe(2);

  read(branchStatus({ refsRevision: 2, aheadOfDefaultCount: 2 }));
  await Promise.resolve();
  expect(reads).toBe(3);

  read(branchStatus({ refsRevision: 2, aheadOfDefaultCount: 2, aheadCount: 2 }));
  await Promise.resolve();
  expect(reads).toBe(4);

  read(branchStatus({ refsRevision: 2, aheadOfDefaultCount: 2, aheadCount: 2, behindCount: 1 }));
  await Promise.resolve();
  expect(reads).toBe(5);
  first();
});
