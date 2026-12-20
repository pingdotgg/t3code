import * as NodePath from "node:path";
import * as NodeModule from "node:module";
import * as React from "react";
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

vi.mock("react-native", () => ({ Platform: { OS: "ios" } }));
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
  fileReturnToThread,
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
  screen.open(inspector);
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
  expect(screen.state.routes).toHaveLength(2);
  expect(screen.state.routes.at(-1)).toMatchObject({
    key: screen.parentKey,
    params: {
      ...screen.source,
      inspector: { type: "thread", environmentId: screen.source.environmentId, threadId: "child" },
    },
  });
});

it.each(["main chat", "parent chat", "delegate"])(
  "returns from a file opened in the %s to the original chat in one action",
  (origin) => {
    using screen = setup(false);
    const child = { ...screen.source, threadId: "child" };
    if (origin !== "main chat") expect(screen.open({ type: "thread", ...child })).toBe(true);
    const thread = origin === "delegate" ? child : screen.source;
    const before = screen.state;
    const paths = origin === "delegate" ? [["docs"], ["docs", "README.md"]] : [["README.md"]];
    for (const path of paths) {
      screen.dispatch(StackActions.push("ThreadFile", { ...thread, path }));
    }
    const { action, revealInspector } = fileReturnToThread(screen.state, thread);
    expect(revealInspector).toBe(origin === "delegate");
    // The text-selection guard swallows POP, so Return to chat must not be one.
    expect(action.type).toBe("POP_TO");
    screen.dispatch(action);
    expect(screen.state.routes).toEqual(before.routes);
    expect(screen.state.index).toBe(before.index);
  },
);

it.each(["other environment", "maximized delegate"])(
  "keeps the existing return-to-chat behavior for a file from the %s",
  (origin) => {
    using screen = setup(false);
    const child = { ...screen.source, threadId: "child" };
    expect(screen.open({ type: "thread", ...child })).toBe(true);
    if (origin === "maximized delegate") {
      screen.dispatch(StackActions.push("ThreadInspectorFullscreen", child));
    }
    const thread = origin === "other environment" ? { ...child, environmentId: "other" } : child;
    const before = screen.state.routes;
    screen.dispatch(StackActions.push("ThreadFile", { ...thread, path: ["README.md"] }));
    screen.dispatch(fileReturnToThread(screen.state, thread).action);
    expect(screen.state.routes.slice(0, -1)).toEqual(before);
    expect(screen.state.routes.at(-1)).toMatchObject({ name: "Thread", params: thread });
  },
);
it.each([
  { inspectorSupported: true, fromAgents: false },
  { inspectorSupported: true, fromAgents: true },
  { inspectorSupported: false, fromAgents: false },
  { inspectorSupported: false, fromAgents: true },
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

it.each([
  { confirmFrom: "parent", routes: ["Home", "Thread"] },
  // A side thread's review, opened from the parent's inspector, sits above the parent's route.
  { confirmFrom: "child", routes: ["Home", "Thread", "ThreadReview", "Thread"] },
])(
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
  screen.open(inspector);
  expect(screen.state.routes).toHaveLength(2);
  expect(screen.state.routes.at(-1)).toMatchObject({
    key: screen.parentKey,
    params: { ...screen.source, inspector },
  });
});

it.each(["thread", "device"] as const)(
  "keeps the parent when a maximized child opens a %s preview",
  (type) => {
    using screen = setup(false, true);
    const child = { ...screen.source, threadId: "child" };
    const originalState = screen.state;
    expect(screen.open({ type, ...child, threadId: "grandchild" }, child)).toBe(false);
    expect(screen.state).toEqual(originalState);
    screen.dispatch(StackActions.pop());
    expect(screen.state.routes.at(-1)).toMatchObject({
      key: screen.parentKey,
      params: screen.source,
    });
  },
);

it("keeps the parent when the maximized child's Agents sheet opens another child", () => {
  using screen = setup(true, true);
  const child = { ...screen.source, threadId: "child" };
  const originalState = screen.state;
  expect(screen.open({ type: "thread", ...child, threadId: "grandchild" }, child)).toBe(false);
  expect(screen.state).toEqual(originalState);
});

it("keeps a focused inspector registered across renders and updates its content", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const requireMobile = NodeModule.createRequire(import.meta.url);
  const listeners = { focus: new Set<() => void>(), blur: new Set<() => void>() };
  let focused = true;
  let activeRender: (() => React.ReactNode) | undefined;
  const deactivate = vi.fn(() => {
    activeRender = undefined;
  });
  const registerWorkspaceInspector = vi.fn(
    (content: { readonly panes: ReadonlyArray<{ readonly render: () => React.ReactNode }> }) => {
      activeRender = content.panes[0]?.render;
      return deactivate;
    },
  );
  const navigation = {
    isFocused: () => focused,
    addListener(event: "focus" | "blur", listener: () => void) {
      listeners[event].add(listener);
      return () => {
        listeners[event].delete(listener);
      };
    },
  };
  const navigationContext = React.createContext(navigation);
  const routeContext = React.createContext({ key: "file" });
  const babel = requireMobile("@babel/core") as {
    transformFileSync(file: string, options: Record<string, unknown>): { code: string };
  };
  const compiled = babel.transformFileSync(
    NodePath.resolve(__dirname, "../layout/AdaptiveWorkspaceLayout.tsx"),
    {
      babelrc: false,
      configFile: false,
      presets: [
        [
          requireMobile.resolve("babel-preset-expo"),
          { unstable_transformImportMeta: true, enableBabelRuntime: false },
        ],
      ],
      caller: {
        name: "metro",
        bundler: "metro",
        platform: "ios",
        isDev: false,
        isServer: false,
        isNodeModule: false,
        supportsStaticESM: false,
        supportsReactCompiler: true,
      },
    },
  );
  const exports: {
    Inspector?: (props: {
      readonly content: {
        readonly active: string;
        readonly panes: ReadonlyArray<{ readonly key: string; readonly render: () => string }>;
      };
    }) => null;
  } = {};
  const load = (name: string) => {
    if (name === "react" || name.startsWith("react/")) return requireMobile(name);
    if (name === "./adaptive-workspace-context")
      return {
        useAdaptiveWorkspaceLayout: () => ({ registerWorkspaceInspector }),
      };
    if (name === "@react-navigation/native")
      return {
        NavigationContext: navigationContext,
        NavigationRouteContext: routeContext,
      };
    if (name === "./workspace-presentation-context")
      return { WorkspaceVisibleRouteContext: React.createContext(null) };
    return {};
  };
  new Function("require", "exports", compiled.code)(load, exports);
  const Inspector = exports.Inspector!;
  const contents = new Map<string, Parameters<typeof Inspector>[0]["content"]>();
  function Screen({ content }: { content: string | undefined }) {
    if (content === undefined) return null;
    let panes = contents.get(content);
    if (!panes) {
      panes = { active: "main", panes: [{ key: "main", render: () => content }] };
      contents.set(content, panes);
    }
    return <Inspector content={panes} />;
  }
  const root = createRoot(document.createElement("div"));
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const render = (content: string | undefined) =>
    act(() => root.render(<Screen content={content} />));
  const first = "first";
  render(first);
  registerWorkspaceInspector.mockClear();
  deactivate.mockClear();
  render(first);
  render(first);
  expect(registerWorkspaceInspector).not.toHaveBeenCalled();
  expect(deactivate).not.toHaveBeenCalled();
  const second = "second";
  render(second);
  expect(registerWorkspaceInspector).toHaveBeenCalledTimes(1);
  const paneContainer = document.createElement("div");
  const paneRoot = createRoot(paneContainer);
  using _pane = { [Symbol.dispose]: () => act(() => paneRoot.unmount()) };
  act(() => paneRoot.render(activeRender?.()));
  expect(paneContainer.textContent).toBe("second");
  const emit = (event: "focus" | "blur") =>
    act(() => {
      focused = event === "focus";
      for (const listener of listeners[event]) listener();
    });
  emit("blur");
  expect(deactivate).toHaveBeenCalledTimes(1);
  registerWorkspaceInspector.mockClear();
  render(first);
  expect(registerWorkspaceInspector).not.toHaveBeenCalled();
  emit("focus");
  expect(registerWorkspaceInspector).toHaveBeenCalledTimes(1);
  emit("focus");
  expect(registerWorkspaceInspector).toHaveBeenCalledTimes(1);
  render(undefined);
  expect(activeRender).toBeUndefined();
  render(second);
  expect(activeRender).toBeDefined();
  act(() => root.unmount());
  expect(activeRender).toBeUndefined();
  expect(listeners.focus.size + listeners.blur.size).toBe(0);
});
