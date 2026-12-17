import * as NodeModule from "node:module";
import * as React from "react";
import { Platform } from "react-native";
import { act, useLayoutEffect } from "react";
import { createRoot } from "react-dom/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  dispatch: (_action: unknown) => {},
  getState: (): unknown => undefined,
  getRoute: (): unknown => undefined,
  inspectorSupported: true,
}));

vi.mock("react-native", () => ({ Platform: { OS: process.env.T3_MOBILE_TEST_PLATFORM ?? "ios" } }));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  useWorkspacePaneState: () => ({ fileInspector: { supported: harness.inspectorSupported } }),
}));
vi.mock("@react-navigation/native", async () => {
  const { createRequire } = await import("node:module");
  const requireNavigation = createRequire(
    createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  );
  return {
    StackActions: requireNavigation("@react-navigation/routers").StackActions,
    useNavigation: () => ({ dispatch: harness.dispatch, getState: harness.getState }),
    useRoute: () => harness.getRoute(),
  };
});

import {
  fileReturnToThreadAction,
  useOpenThreadInspector,
  useReturnToThread,
} from "./thread-inspector-navigation";
import { useOpenLinkedThread, useOpenLinkedThreadRead } from "./useOpenLinkedThread";

const requireNavigation = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { StackRouter, StackActions } = requireNavigation("@react-navigation/routers") as {
  StackRouter: typeof import("@react-navigation/native").StackRouter;
  StackActions: typeof import("@react-navigation/native").StackActions;
};

function setup(fromAgents: boolean, fullscreen = false, inspectorSupported = true) {
  harness.inspectorSupported = inspectorSupported;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const router = StackRouter({});
  const options = {
    routeNames: [
      "Home",
      "Thread",
      "ThreadFile",
      "ThreadAgents",
      "ThreadInspectorFullscreen",
      "LinkedThread",
      "ThreadReview",
      "GitConfirm",
    ],
    routeParamList: {},
    routeGetIdList: {},
  };
  let state = router.getInitialState(options);
  const dispatch = (action: Parameters<typeof router.getStateForAction>[1]) => {
    const next = router.getStateForAction(state, action, options);
    if (!next) throw new Error(`Rejected ${action.type}`);
    state = router.getRehydratedState(next, options);
  };
  harness.dispatch = (action) => dispatch(action as Parameters<typeof dispatch>[0]);
  harness.getState = () => state;
  harness.getRoute = () => state.routes.at(-1);
  const source = { environmentId: "remote-environment", threadId: "parent" };
  dispatch(StackActions.push("Thread", { ...source, prompt: "retained prompt" }));
  const parentKey = state.routes.at(-1)!.key;
  if (fullscreen)
    dispatch(StackActions.push("ThreadInspectorFullscreen", { ...source, threadId: "child" }));
  if (fromAgents)
    dispatch(
      StackActions.push("ThreadAgents", fullscreen ? { ...source, threadId: "child" } : source),
    );
  let openInspector: ReturnType<typeof useOpenThreadInspector>;
  let openLinkedThread: ReturnType<typeof useOpenLinkedThread>;
  let openLinkedThreadRead: ReturnType<typeof useOpenLinkedThreadRead>;
  let returnToThread: ReturnType<typeof useReturnToThread>;
  function Probe() {
    const open = useOpenThreadInspector();
    const openLinked = useOpenLinkedThread();
    const openLinkedRead = useOpenLinkedThreadRead();
    const returnTo = useReturnToThread();
    useLayoutEffect(() => {
      openInspector = open;
      openLinkedThread = openLinked;
      openLinkedThreadRead = openLinkedRead;
      returnToThread = returnTo;
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  return {
    source,
    parentKey,
    dispatch,
    get state() {
      return state;
    },
    open(target: Parameters<typeof openInspector>[1], from = source) {
      let opened = false;
      act(() => {
        opened = openInspector(from, target);
      });
      return opened;
    },
    openLinked(threadId: string) {
      act(() => openLinkedThread({ environmentId: source.environmentId, threadId }));
    },
    openLinkedRead(...input: Parameters<typeof openLinkedThreadRead>) {
      act(() => openLinkedThreadRead(...input));
    },
    returnTo(thread: Parameters<typeof returnToThread>[0]) {
      act(() => returnToThread(thread));
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
    },
  };
}

it("opens a subagent from the Agents sheet without replacing the parent thread", () => {
  using screen = setup(true);
  const inspector = {
    type: "thread",
    environmentId: screen.source.environmentId,
    threadId: "child",
  } as const;
  const originalState = screen.state;
  const opened = screen.open(inspector);
  if (Platform.OS === "android") {
    expect(opened).toBe(false);
    expect(screen.state).toEqual(originalState);
    return;
  }
  expect(opened).toBe(true);
  expect(screen.state.routes.map((route) => route.name)).toEqual(["Home", "Thread"]);
  expect(screen.state.routes.at(-1)).toMatchObject({
    key: screen.parentKey,
    params: { ...screen.source, prompt: "retained prompt", inspector },
  });
  screen.dispatch(StackActions.push("ThreadInspectorFullscreen", inspector));
  screen.dispatch(StackActions.pop());
  expect(screen.state.routes.at(-1)).toMatchObject({
    key: screen.parentKey,
    params: { ...screen.source, inspector },
  });
});

it("opens a completion link in the parent inspector", () => {
  using screen = setup(false);
  screen.openLinked("child");
  if (Platform.OS === "android") {
    expect(screen.state.routes).toHaveLength(3);
    expect(screen.state.routes.at(-1)).toMatchObject({
      name: "Thread",
      params: { environmentId: screen.source.environmentId, threadId: "child" },
    });
    expect(screen.state.routes[1]).toMatchObject({ key: screen.parentKey, params: screen.source });
    return;
  }
  expect(screen.state.routes).toHaveLength(2);
  expect(screen.state.routes.at(-1)).toMatchObject({
    key: screen.parentKey,
    params: {
      ...screen.source,
      inspector: { type: "thread", environmentId: screen.source.environmentId, threadId: "child" },
    },
  });
});

it("returns from a delegate file to the original split in one action", () => {
  using screen = setup(false);
  const child = { ...screen.source, threadId: "child" };
  expect(screen.open({ type: "thread", ...child })).toBe(true);
  const split = screen.state;
  for (const path of [["docs"], ["docs", "README.md"]]) {
    screen.dispatch(StackActions.push("ThreadFile", { ...child, path }));
  }
  const action = fileReturnToThreadAction(screen.state, child);
  // The text-selection guard swallows POP, so Return to chat must not be one.
  expect(action.type).toBe("POP_TO");
  screen.dispatch(action);
  expect(screen.state.routes).toEqual(split.routes);
  expect(screen.state.index).toBe(split.index);
});

it.each(["parent", "other environment", "maximized delegate"])(
  "keeps the existing return-to-chat behavior for a file from the %s",
  (origin) => {
    using screen = setup(false);
    const child = { ...screen.source, threadId: "child" };
    expect(screen.open({ type: "thread", ...child })).toBe(true);
    if (origin === "maximized delegate") {
      screen.dispatch(StackActions.push("ThreadInspectorFullscreen", child));
    }
    const thread =
      origin === "parent"
        ? screen.source
        : origin === "other environment"
          ? { ...child, environmentId: "other" }
          : child;
    const before = screen.state.routes;
    screen.dispatch(StackActions.push("ThreadFile", { ...thread, path: ["README.md"] }));
    screen.dispatch(fileReturnToThreadAction(screen.state, thread));
    expect(screen.state.routes.slice(0, -1)).toEqual(before);
    expect(screen.state.routes.at(-1)).toMatchObject({ name: "Thread", params: thread });
  },
);

it.each([
  { inspectorSupported: true, fromAgents: false },
  { inspectorSupported: false, fromAgents: false },
])(
  "opens a linked environment's thread in the inspector where there is one ($inspectorSupported, from Agents $fromAgents)",
  ({ inspectorSupported, fromAgents }) => {
    using screen = setup(fromAgents, false, inspectorSupported);
    const thread = {
      environmentId: EnvironmentId.make("linked-vm"),
      threadId: ThreadId.make("there"),
    };
    const linked = { viaEnvironmentId: EnvironmentId.make("remote-environment"), label: "fs-17" };
    screen.openLinkedRead(thread, linked, "Fix the build", {
      source: screen.source,
      replace: fromAgents,
    });
    if (inspectorSupported) {
      // Beside the parent, like a subagent or a side chat; the Agents sheet gives way.
      expect(screen.state.routes.map((route) => route.name)).toEqual(["Home", "Thread"]);
      expect(screen.state.routes.at(-1)).toMatchObject({
        key: screen.parentKey,
        params: {
          inspector: {
            type: "linkedThread",
            ...thread,
            linked: { ...linked, title: "Fix the build" },
          },
        },
      });
      return;
    }
    // A phone has no inspector: the read-only thread takes the screen, replacing the sheet.
    expect(screen.state.routes.map((route) => route.name)).toEqual([
      "Home",
      "Thread",
      "LinkedThread",
    ]);
    expect(screen.state.routes.at(-1)?.params).toEqual({
      ...thread,
      ...linked,
      title: "Fix the build",
    });
  },
);

it.each([{ confirmFrom: "parent", routes: ["Home", "Thread"] }])(
  "returns from a Git confirmation to the $confirmFrom thread without replacing another",
  ({ confirmFrom, routes }) => {
    using screen = setup(false);
    const inspector = { type: "device", ...screen.source } as const;
    screen.open(inspector);
    const thread = { ...screen.source, threadId: confirmFrom };
    if (confirmFrom !== "parent") screen.dispatch(StackActions.push("ThreadReview", thread));
    screen.dispatch(StackActions.push("GitConfirm", thread));
    screen.returnTo(thread);
    expect(screen.state.routes.map((route) => route.name)).toEqual(routes);
    expect(screen.state.routes[1]).toMatchObject({
      key: screen.parentKey,
      params: { ...screen.source, prompt: "retained prompt", inspector },
    });
    expect(screen.state.routes.at(-1)?.params).toMatchObject(thread);
  },
);

it("switches between subagents and devices in the same parent route", () => {
  using screen = setup(false);
  screen.open({ type: "thread", environmentId: screen.source.environmentId, threadId: "child" });
  const inspector = { type: "device", ...screen.source } as const;
  const originalState = screen.state;
  const opened = screen.open(inspector);
  if (Platform.OS === "android") {
    expect(opened).toBe(false);
    expect(screen.state).toEqual(originalState);
    return;
  }
  expect(opened).toBe(true);
  expect(screen.state.routes).toHaveLength(2);
  expect(screen.state.routes.at(-1)).toMatchObject({
    key: screen.parentKey,
    params: { ...screen.source, inspector },
  });
});
