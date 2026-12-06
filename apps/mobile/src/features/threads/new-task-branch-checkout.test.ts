import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  type BranchCheckoutRequest,
  type BranchCheckoutResult,
  branchCheckoutRequestKey,
  makeNewTaskBranchCheckouts,
} from "./new-task-branch-checkout";

function request(flowKey: string, branch: string): BranchCheckoutRequest {
  return {
    windowId: 1,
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
const failure: BranchCheckoutResult = AsyncResult.fail(new Error("boom"));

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
  it("handles a failure only after the route is released, and never once it left", async () => {
    const { checkouts, runs, holds, onFailure } = setup();
    const registry = AtomRegistry.make();
    const keyA = branchCheckoutRequestKey(request("flow-a", "a"));
    const keyB = branchCheckoutRequestKey(request("flow-b", "b"));
    const unmountA = registry.mount(checkouts.atom(keyA));
    const unmountB = registry.mount(checkouts.atom(keyB));

    await vi.waitFor(() => expect(runs).toHaveLength(1));
    runs[0]!.settle(failure);
    await vi.waitFor(() => expect(runs).toHaveLength(2));
    expect(onFailure).not.toHaveBeenCalled();
    checkouts.release(keyA);
    await vi.waitFor(() => expect(onFailure).toHaveBeenCalledTimes(1));
    expect(onFailure.mock.calls[0]![0]).toMatchObject({ flowKey: "flow-a", windowId: 1 });

    checkouts.prune(new Set(["flow-a"]));
    runs[1]!.settle(failure);
    checkouts.release(keyB);
    // The hold settles only after the failure continuation has run.
    await holds[1];
    expect(onFailure).toHaveBeenCalledTimes(1);
    unmountA();
    unmountB();
  });
});
