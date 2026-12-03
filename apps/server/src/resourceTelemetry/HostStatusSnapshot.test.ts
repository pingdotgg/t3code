import { assert, it } from "vite-plus/test";

import { selectFactoryThreads } from "./HostStatusSnapshot.ts";

it("keeps live and pending threads and both attempts when a checked-out attempt remains", () => {
  const thread = (
    id: string,
    branch: string,
    worktreePath: string | null,
    status = "completed",
  ) => ({
    id,
    projectId: "project",
    branch,
    worktreePath,
    status,
    pendingRuntimeRequest: null,
  });
  const result = selectFactoryThreads(
    [
      thread("first", "agent/issue-1", "/old-path"),
      thread("retry", "agent/issue-1-try2", "/kept-path"),
      thread("failed-start", "agent/issue-1-try2", null, "failed"),
      thread("gone", "agent/issue-2", "/old-path"),
      thread("live", "agent/issue-3", null, "running"),
      { ...thread("pending", "agent/issue-4", null), pendingRuntimeRequest: {} },
      thread("finished-supervisor", "supervisor/scan", null),
    ],
    new Set(["/kept-path"]),
  );
  assert.deepEqual(
    result.selected.map(({ id }) => id),
    ["first", "retry", "failed-start", "live", "pending"],
  );
  assert.deepEqual(result.omittedIssueBranches, ["project/agent/issue-2"]);
});
