import { assert, it } from "@effect/vitest";
import * as Story from "effect/ui/testing/Story";

import {
  DataBranchPicker,
  DataBranchPickerEvents,
  DataBranchPickerMessage,
  LoadMoreBranches,
} from "./DataBranchPicker.ts";

const branch = (name: string) => ({
  name,
  isRemote: false,
  isDefault: false,
  current: false,
  worktreePath: null,
});

const props = { label: "Base branch", cwd: "/repo", value: "main", startFromOrigin: false };

it("the worktree base branch picker loads more refs as its list reaches the end, as apps/web (#47892)", () => {
  const s = Story.start(DataBranchPicker, props)
    .loaded("branches", { refs: [branch("main")], totalCount: 3, nextCursor: 1 })
    .send(DataBranchPickerMessage.RequestedOpenMenu())
    .send(DataBranchPickerMessage.ReachedBranchesEnd())
    .expectExact(LoadMoreBranches.make({ cwd: "/repo", query: "", cursor: 1 }));
  assert.isTrue(s.current.model.more?.loading);
  // The end showing again while the page loads asks for nothing more.
  s.keepPending(LoadMoreBranches).send(DataBranchPickerMessage.ReachedBranchesEnd());
  assert.strictEqual(s.current.pending.length, 1);
  s.resolve(LoadMoreBranches, {
    refs: [branch("feature"), branch("fix")],
    totalCount: 3,
    nextCursor: null,
  });
  assert.deepStrictEqual(
    s.current.model.more?.refs.map((entry) => entry.name),
    ["feature", "fix"],
  );
  // Every ref is listed, so the end asks for nothing; a loaded ref can be picked.
  s.send(DataBranchPickerMessage.ReachedBranchesEnd())
    .expectNone()
    .send(DataBranchPickerMessage.PickedBranch({ name: "fix" }))
    .emitted(DataBranchPickerEvents.Picked({ name: "fix" }));
});

it("a failed page of base branches says so and the list's end asks for it again, as apps/web (#69574)", () => {
  const s = Story.start(DataBranchPicker, props)
    .loaded("branches", { refs: [branch("main")], totalCount: 3, nextCursor: 1 })
    .send(DataBranchPickerMessage.RequestedOpenMenu())
    .send(DataBranchPickerMessage.ReachedBranchesEnd())
    .resolve(LoadMoreBranches, null);
  assert.isTrue(s.current.model.more?.failed);
  s.send(DataBranchPickerMessage.ReachedBranchesEnd()).expectExact(
    LoadMoreBranches.make({ cwd: "/repo", query: "", cursor: 1 }),
  );
  assert.isFalse(s.current.model.more?.failed);
});
