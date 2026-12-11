import { describe, expect, it } from "vite-plus/test";

import { advanceWorkspaceVisit, workspaceRevisionOf } from "./useWorkspaceRevision";

function visitThread(threadKey: string, unloaded: boolean, mutationId: string | null) {
  let visit = advanceWorkspaceVisit(null, { threadKey, unloaded, mutationId }, "view");
  return (next: { unloaded: boolean; mutationId: string | null }) => {
    visit = advanceWorkspaceVisit(visit, { threadKey, ...next }, "view");
    return workspaceRevisionOf(visit, next.mutationId);
  };
}

describe("workspace revision", () => {
  it("keeps the visit's revision for the mutation id the history loads with, not for a later one", () => {
    const render = visitThread("thread-b", true, null);
    const pending = render({ unloaded: true, mutationId: null });
    expect(pending.pending).toBe(true);
    expect(pending.revision).not.toBeNull();

    expect(render({ unloaded: false, mutationId: "b1" })).toEqual({
      revision: pending.revision,
      pending: false,
    });
    expect(render({ unloaded: false, mutationId: "b2" }).revision).toBe("b2");
    expect(render({ unloaded: false, mutationId: "b1" }).revision).toBe(pending.revision);
  });

  it("treats the first mutation of a thread whose history loaded without one as a change", () => {
    const render = visitThread("thread-b", true, null);
    const loaded = render({ unloaded: false, mutationId: null });
    expect(loaded.revision).not.toBeNull();
    expect(render({ unloaded: false, mutationId: "b1" }).revision).toBe("b1");
  });
});
