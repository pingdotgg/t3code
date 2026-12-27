import * as NodeModule from "node:module";
import { describe, expect, it } from "vite-plus/test";
import { liveNewTaskFlowKeys, newTaskFlowKey } from "../../threads/new-task-flow-state";
import {
  selectWorkspaceDetail,
  setNativelyPoppingWorkspaceRoute,
  workspaceDetailLinkAction,
  workspaceDetailRouter,
  type WorkspaceDetail,
} from "./workspace-detail-selection";

const require = NodeModule.createRequire(import.meta.url);
const requireFromNative = NodeModule.createRequire(
  require.resolve("@react-navigation/native/package.json"),
);
const requireFromCore = NodeModule.createRequire(
  requireFromNative.resolve("@react-navigation/core/package.json"),
);
const { StackActions, StackRouter } = requireFromCore("@react-navigation/routers") as {
  readonly StackActions: typeof import("@react-navigation/native").StackActions;
  readonly StackRouter: typeof import("@react-navigation/native").StackRouter;
};

const base = StackRouter({});
const router = { ...base, ...workspaceDetailRouter(base) };
const options = {
  routeNames: [
    "Home",
    "Thread",
    "ThreadFiles",
    "PullRequest",
    "PullRequestReviewers",
    "Settings",
    "SettingsAppearance",
    "GitOverview",
  ],
  routeParamList: {},
  routeGetIdList: {},
};
type State = ReturnType<typeof base.getInitialState>;
type RouterAction = Parameters<typeof base.getStateForAction>[1];

const threadA = { name: "Thread", params: { environmentId: "env", threadId: "a" } } as const;
const threadB = { name: "Thread", params: { environmentId: "env", threadId: "b" } } as const;
const pullRequest = {
  name: "PullRequest",
  params: { environmentId: "env", projectId: "p", repository: "o/r", number: 1, host: "h" },
} as const;

function apply(state: State, action: Parameters<typeof base.getStateForAction>[1]) {
  const next = router.getStateForAction(state, action, options);
  if (!next) throw new Error(`Router rejected ${action.type}`);
  // React Navigation rehydrates every state a router returns, as a stale RESET needs.
  return base.getRehydratedState(next as State, options);
}

function select(
  state: State,
  detail: WorkspaceDetail,
  sheet?: Parameters<typeof selectWorkspaceDetail>[1],
) {
  return apply(state, selectWorkspaceDetail(detail, sheet) as unknown as RouterAction);
}

function push(state: State, name: string, params?: object) {
  return apply(state, StackActions.push(name, params));
}

const home = () => base.getInitialState(options);
const page = (state: State) => ({
  names: state.routes.map((route) => route.name),
  index: state.index,
});

describe("selectWorkspaceDetail", () => {
  // regression: #66795, a dictated send from the draft finishes after another thread was selected.
  it("reuses a draft's route key without still showing the draft", () => {
    const draft = push(home(), "Thread", { draft: { requestId: "draft" } });
    const flowKey = newTaskFlowKey(draft.routes[1]!)!;
    const selected = select(draft, threadB);
    expect(selected.routes[1]!.key).toBe(draft.routes[1]!.key);
    expect(liveNewTaskFlowKeys(draft).has(flowKey)).toBe(true);
    expect(liveNewTaskFlowKeys(selected).has(flowKey)).toBe(false);
  });

  it("swaps the open thread in place instead of pushing another", () => {
    const first = select(home(), threadA);
    const second = select(first, threadB);
    expect(page(second)).toEqual({ names: ["Home", "Thread"], index: 1 });
    expect(second.routes[1]?.key).toBe(first.routes[1]?.key);
    expect(second.routes[1]?.params).toEqual(threadB.params);
  });

  it.each([
    ["a page drilled into from the thread", (state: State) => push(state, "ThreadFiles")],
    ["a sheet", (state: State) => push(state, "GitOverview")],
  ])("leaves only the selection when %s is on top", (_, drillIn) => {
    const thread = select(home(), threadA);
    const selected = select(drillIn(thread), threadA);
    expect(page(selected)).toEqual({ names: ["Home", "Thread"], index: 1 });
    expect(selected.routes[1]?.key).toBe(thread.routes[1]?.key);
  });

  it("replaces another tab's page and Settings with the selection", () => {
    const settings = push(push(select(home(), threadA), "Settings"), "SettingsAppearance");
    const selected = select(settings, pullRequest);
    expect(page(selected)).toEqual({ names: ["Home", "PullRequest"], index: 1 });
    expect(selected.routes[0]?.key).toBe(settings.routes[0]?.key);
  });

  it("puts Home under a cold-linked page and a sheet over the selection", () => {
    const cold = apply(home(), { type: "RESET", payload: { index: 0, routes: [pullRequest] } });
    const selected = select(cold, pullRequest, {
      name: "PullRequestReviewers",
      params: pullRequest.params,
    });
    expect(page(selected)).toEqual({
      names: ["Home", "PullRequest", "PullRequestReviewers"],
      index: 2,
    });
  });
});

describe("pushing a pull request", () => {
  it("updates the one already on top instead of stacking a copy", () => {
    const shown = push(select(home(), threadA), pullRequest.name, pullRequest.params);
    const target = { ...pullRequest.params, navigationUrl: "u", navigationId: 1 };
    const again = push(shown, pullRequest.name, target);
    expect(page(again)).toEqual({ names: ["Home", "Thread", "PullRequest"], index: 2 });
    expect(again.routes[2]?.key).toBe(shown.routes[2]?.key);
    expect(again.routes[2]?.params).toEqual(target);
  });

  it("opens a new page over the one native Back is popping", () => {
    const shown = push(select(home(), threadA), pullRequest.name, pullRequest.params);
    setNativelyPoppingWorkspaceRoute(shown.routes[2]?.key ?? null);
    try {
      const opened = push(shown, pullRequest.name, pullRequest.params);
      expect(page(opened)).toEqual({
        names: ["Home", "Thread", "PullRequest", "PullRequest"],
        index: 3,
      });
    } finally {
      setNativelyPoppingWorkspaceRoute(null);
    }
  });

  it("still opens over a sheet covering the same pull request", () => {
    const shown = push(select(home(), pullRequest), "GitOverview");
    const opened = push(shown, pullRequest.name, pullRequest.params);
    expect(page(opened)).toEqual({
      names: ["Home", "PullRequest", "GitOverview", "PullRequest"],
      index: 3,
    });
  });
});

describe("workspaceDetailLinkAction", () => {
  it("selects a linked thread or pull request, and leaves other links alone", () => {
    expect(workspaceDetailLinkAction({ routes: [{ name: "Home" }, threadA] })).toEqual(
      selectWorkspaceDetail(threadA),
    );
    expect(workspaceDetailLinkAction({ routes: [pullRequest] })).toEqual(
      selectWorkspaceDetail(pullRequest),
    );
    expect(
      workspaceDetailLinkAction({
        routes: [{ name: "Home" }, { name: "Settings" }, { name: "SettingsAppearance" }],
      }),
    ).toBeUndefined();
  });
});
