import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  type BranchCheckoutRequest,
  type BranchCheckoutResult,
  branchCheckoutRequestKey,
  makeNewTaskBranchCheckouts,
} from "./new-task-branch-checkout";

function request(flowKey: string, branch: string): BranchCheckoutRequest {
  return {
    flowKey,
    routeKey: flowKey,
    environmentId: null,
    workspaceRoot: "/repo",
    branch,
    worktreePath: null,
  };
}

function setup() {
  const runs: Array<{
    readonly request: BranchCheckoutRequest;
    readonly settle: (result: BranchCheckoutResult) => void;
  }> = [];
  const holds: Array<Promise<unknown>> = [];
  const onFailure = vi.fn();
  const checkouts = makeNewTaskBranchCheckouts({
    run: (input) =>
      new Promise((resolve) => {
        runs.push({ request: input, settle: resolve });
      }),
    holdNavigation: (operation) => holds.push(operation),
    onFailure,
  });
  return { checkouts, runs, holds, onFailure };
}

const success = (name: string): BranchCheckoutResult =>
  AsyncResult.success({ name, current: true, isDefault: false, worktreePath: null });

describe("new task branch checkouts", () => {
  it("runs once per request even when its atom node is removed and rebuilt", async () => {
    const { checkouts, runs } = setup();
    const key = branchCheckoutRequestKey(request("flow-a", "feature"));

    // A render read with no subscriber, then the node is dropped before the
    // subscription commits, then the subscription builds a fresh node.
    const tasks: Array<() => void> = [];
    const registry = AtomRegistry.make({
      scheduleTask: (task) => {
        tasks.push(task);
        return () => undefined;
      },
    });
    const flushRemovals = () => tasks.splice(0).forEach((task) => task());

    registry.get(checkouts.atom(key));
    await vi.waitFor(() => expect(runs).toHaveLength(1));
    flushRemovals();
    expect(registry.getNodes().size).toBe(0);
    const unmount = registry.mount(checkouts.atom(key));
    runs[0]!.settle(success("feature"));
    await vi.waitFor(() =>
      expect(AsyncResult.isSuccess(registry.get(checkouts.atom(key)))).toBe(true),
    );
    unmount();

    expect(runs).toHaveLength(1);
  });
});
