import { VcsStatusResult } from "@t2code/contracts/git";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { expect, it } from "vite-plus/test";

import { branchChangesStatusRevision, revisionedQuery, workingTreeStatusRevision } from "./revisionedQuery.ts";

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

it("rereads the Uncommitted list when a different file changes at the same totals", async () => {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  const read = (current: VcsStatusResult) => {
    const detail = workingTreeStatusRevision(current);
    return registry.mount(revisionedQuery(query, null, detail === undefined ? {} : { detail }));
  };

  const first = read(status(1, "first.txt"));
  await Promise.resolve();
  expect(reads).toBe(1);

  read(status(1, "second.txt"));
  await Promise.resolve();
  expect(reads).toBe(2);
  first();
});

it("rereads the branch diff when the first status it sees is for a branch checked out since", async () => {
  let reads = 0;
  const query = Atom.make(() => (reads += 1)).pipe(Atom.keepAlive);
  const registry = AtomRegistry.make();
  const read = (current: VcsStatusResult | undefined) => {
    const detail = branchChangesStatusRevision(current);
    return registry.mount(
      revisionedQuery(query, "mutation-1", detail === undefined ? {} : { detail }),
    );
  };

  // Read while status is still pending, as the first branch.
  const pending = read(undefined);
  await Promise.resolve();
  expect(reads).toBe(1);

  read(status(0, "a.txt", "second-topic"));
  await Promise.resolve();
  expect(reads).toBe(2);
  // The same status read again, as a rerender does, does not refetch.
  read(status(0, "a.txt", "second-topic"));
  await Promise.resolve();
  expect(reads).toBe(2);
  pending();
});
