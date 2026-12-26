import { describe, expect, it } from "vite-plus/test";
import { pullRequestAgentThreadActions } from "./pullRequestAgentTasks";
import { IsoDateTime, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";

describe("PR agent tasks", () => {
  it("lists a new thread, active threads, then settled ones in their own submenu", () => {
    const thread = {
      id: ThreadId.make("thread-one"),
      projectId: ProjectId.make("project-one"),
      title: "Existing work",
      archivedAt: null,
    };
    const archived = {
      ...thread,
      id: ThreadId.make("thread-two"),
      archivedAt: IsoDateTime.make("2026-10-09T10:00:00.000Z"),
    };
    const settled = { ...thread, settled: true };
    const actions = pullRequestAgentThreadActions([settled, archived], "ask", true);
    expect(actions.map((action) => action.title)).toEqual([
      "Start a new thread",
      "Existing work",
      "Settled threads",
    ]);
    expect(actions[2]?.subactions).toMatchObject([
      { id: `ask:${settled.id}`, subtitle: "Settled thread" },
    ]);
    expect(pullRequestAgentThreadActions([thread], "ask", false)).toMatchObject([
      { id: `ask:${thread.id}`, subtitle: "Continue thread" },
    ]);
    expect(
      pullRequestAgentThreadActions([settled], "feedback", false)[0]?.subactions,
    ).toMatchObject([{ id: `feedback:${settled.id}`, attributes: { disabled: false } }]);
    expect(pullRequestAgentThreadActions([archived], "feedback", true)[1]).toMatchObject({
      attributes: { disabled: true },
    });
  });
});
