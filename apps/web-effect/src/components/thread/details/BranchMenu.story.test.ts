import { VcsRef } from "@t3tools/contracts/git";
import { assert, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Story from "effect/ui/testing/Story";

import { BranchMenu, BranchMenuEvents, BranchMenuMessage, LoadMoreRefs } from "./BranchMenu.ts";

const decodeRef = Schema.decodeSync(VcsRef);
const ref = (name: string) =>
  decodeRef({ name, current: false, isDefault: false, worktreePath: null });

const props = { cwd: "/repo", branch: "main", trigger: "name" } as const;

it("the branch picker loads more refs as its list reaches the end, as apps/web (#47892)", () => {
  const s = Story.start(BranchMenu, props)
    .send(BranchMenuMessage.RequestedOpen())
    .loaded("refs", { refs: [ref("main")], totalCount: 3, nextCursor: 1 })
    .send(BranchMenuMessage.ReachedRefsEnd())
    .expectExact(LoadMoreRefs.make({ cwd: "/repo", query: "", cursor: 1 }));
  assert.isTrue(s.current.model.more?.loading);
  // The end showing again while the page loads asks for nothing more.
  s.keepPending(LoadMoreRefs).send(BranchMenuMessage.ReachedRefsEnd());
  assert.strictEqual(s.current.pending.length, 1);
  s.resolve(LoadMoreRefs, { refs: [ref("feature"), ref("fix")], totalCount: 3, nextCursor: null });
  assert.deepStrictEqual(
    s.current.model.more?.refs.map((entry) => entry.name),
    ["feature", "fix"],
  );
  // Every ref is listed, so the end asks for nothing; a loaded ref can be picked.
  s.send(BranchMenuMessage.ReachedRefsEnd())
    .expectNone()
    .send(BranchMenuMessage.Picked({ value: "fix" }))
    .emitted(BranchMenuEvents.Switched({ ref: ref("fix") }));
});

it("a failed page says so and the list's end asks for it again, as apps/web (#69574)", () => {
  const s = Story.start(BranchMenu, props)
    .send(BranchMenuMessage.RequestedOpen())
    .loaded("refs", { refs: [ref("main")], totalCount: 3, nextCursor: 1 })
    .send(BranchMenuMessage.ReachedRefsEnd())
    .resolve(LoadMoreRefs, null);
  assert.isTrue(s.current.model.more?.failed);
  s.send(BranchMenuMessage.ReachedRefsEnd()).expectExact(
    LoadMoreRefs.make({ cwd: "/repo", query: "", cursor: 1 }),
  );
  assert.isFalse(s.current.model.more?.failed);
});
