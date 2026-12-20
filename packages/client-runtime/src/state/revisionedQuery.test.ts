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
const status = (insertions: number, path = "a.txt", refName: string | null = "dev") =>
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

it("rereads diffs when headSha changes with unchanged totals or detached HEAD", async () => {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  const branchStatus = (headSha: string, refName: string | null = "dev") =>
    decodeStatus({
      ...status(0, "a.txt", refName),
      headSha,
      branchChanges: { baseRef: "main", insertions: 2, deletions: 1 },
    });
  const read = (detail: string | undefined) =>
    registry.mount(revisionedQuery(query, "m1", detail === undefined ? {} : { detail }));

  const first = read(branchChangesStatusRevision(branchStatus("sha-a")));
  await Promise.resolve();
  expect(reads).toBe(1);
  read(branchChangesStatusRevision(branchStatus("sha-a")));
  await Promise.resolve();
  expect(reads).toBe(1);
  read(branchChangesStatusRevision(branchStatus("sha-b")));
  await Promise.resolve();
  expect(reads).toBe(2);
  first();

  const detachedA = workingTreeStatusRevision(branchStatus("sha-b", null));
  expect(workingTreeStatusRevision(branchStatus("sha-b", null))).toBe(detachedA);
  expect(workingTreeStatusRevision(branchStatus("sha-c", null))).not.toBe(detachedA);
});
