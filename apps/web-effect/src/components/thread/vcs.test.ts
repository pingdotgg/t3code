import type { VcsStatusResult } from "@t3tools/contracts/git";
import { assert, it } from "@effect/vitest";
import { mSource } from "gt-i18n";

import { gitMenuItems, resolveQuickAction } from "./vcs.ts";

const status = (overrides: Partial<VcsStatusResult> = {}): VcsStatusResult => ({
  isRepo: true,
  hasPrimaryRemote: true,
  isDefaultRef: false,
  refName: "feature/test",
  hasWorkingTreeChanges: false,
  workingTree: { files: [], insertions: 0, deletions: 0 },
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: null,
  ...overrides,
});

it("a branch tracking a local upstream with no remote offers no push or PR, as apps/web (#61715)", () => {
  const localTracking = status({ hasPrimaryRemote: false, hasUpstream: true, aheadCount: 1 });
  assert.deepStrictEqual(
    gitMenuItems(localTracking, mSource).map((item) => item.value),
    ["commit"],
  );
  const commit = resolveQuickAction({ ...localTracking, hasWorkingTreeChanges: true }, mSource);
  assert.strictEqual(commit.action, "commit");
  assert.strictEqual(resolveQuickAction(localTracking, mSource).action, "publish");
  assert.strictEqual(
    resolveQuickAction({ ...localTracking, aheadCount: 0, aheadOfDefaultCount: 1 }, mSource).action,
    "publish",
  );
});
