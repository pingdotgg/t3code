import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import type { AnyRouter } from "@tanstack/react-router";
import {
  scopeProjectRef,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { createElement } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

// layoutStore reads whether a layout was saved when it loads; earlier browser test files
// share this origin's storage, so clear it before the imports below evaluate.
vi.hoisted(() => window.localStorage.removeItem("t3code:layout-state:v2"));

import { act, render } from "../../test/render";
import { subscribePreviewAction, type PreviewAction } from "../components/preview/previewActionBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import {
  createLayoutState,
  findLayoutChatForThread,
  findLayoutSurfaceTabs,
  selectFocusedTab,
  THREAD_TERMINAL_SURFACE_ID,
  type LayoutTabContent,
} from "../layout/layoutModel";
import { getLayoutBehavior, useLayoutBehaviorStore } from "../layout/layoutBehavior";
import { useLayoutStore } from "../layout/layoutStore";
import { toggleThreadSurfaceTab } from "../layout/openRules";
import {
  findThreadChat,
  requestLayoutSurfacePlacement,
  useLayoutSurfaceSync,
} from "../layout/surfaceSync";
import * as chatThreadActions from "../lib/chatThreadActions";
import { isMacPlatform } from "../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../state/server";
import * as session from "../state/session";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { installChatRouteCommands } from "./chatRouteCommands";

vi.mock(import("../state/session"), { spy: true });
vi.mock(import("../lib/chatThreadActions"), { spy: true });

type Match = {
  readonly routeId: string;
  readonly pathname: string;
  readonly params?:
    | { readonly environmentId: string; readonly threadId: string }
    | { readonly draftId: string };
};

function routerAt(matches: Match[]) {
  const state = { matches };
  return {
    router: { state } as unknown as AnyRouter,
    navigate: (next: Match[]) => {
      state.matches = next;
    },
  };
}

const CHAT: Match[] = [
  { routeId: "__root__", pathname: "/" },
  { routeId: "/_chat", pathname: "/" },
];

function pressEscape(): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key: "Escape", cancelable: true, bubbles: true });
  window.dispatchEvent(event);
  return event;
}

function pressNewLocalThread() {
  const mac = isMacPlatform(navigator.platform);
  window.dispatchEvent(
    new KeyboardEvent("keydown", {
      key: "n",
      metaKey: mac,
      ctrlKey: !mac,
      shiftKey: true,
      cancelable: true,
      bubbles: true,
    }),
  );
}

function pressMod(key: string): KeyboardEvent {
  const mac = isMacPlatform(navigator.platform);
  const event = new KeyboardEvent("keydown", {
    key,
    metaKey: mac,
    ctrlKey: !mac,
    cancelable: true,
    bubbles: true,
  });
  document.activeElement?.dispatchEvent(event);
  return event;
}

function selectThread(threadKey: string) {
  useThreadSelectionStore.getState().clearSelection();
  useThreadSelectionStore.getState().toggleThread(threadKey);
}

describe("chat route commands", () => {
  it("adopts open surfaces as their chats restore, retaining focus and later user closes", async () => {
    using stack = new DisposableStack();
    const layout = useLayoutStore.getState().layout;
    const panels = useRightPanelStore.getState();
    const terminals = useTerminalUiStateStore.getState();
    stack.defer(() => useLayoutStore.setState({ layout }));
    stack.defer(() => useRightPanelStore.setState(panels));
    stack.defer(() => useTerminalUiStateStore.setState(terminals));
    useLayoutStore.setState({ layout: createLayoutState() });
    useRightPanelStore.setState({ byThreadKey: {} });
    useTerminalUiStateStore.setState({ terminalUiStateByThreadKey: {} });
    const first = scopeThreadRef(EnvironmentId.make("first"), ThreadId.make("thread"));
    const later = scopeThreadRef(EnvironmentId.make("later"), ThreadId.make("thread"));
    for (const threadRef of [first, later]) {
      useRightPanelStore.getState().open(threadRef, "files");
      useRightPanelStore.getState().open(threadRef, "diff");
      useTerminalUiStateStore.getState().setTerminalOpen(threadRef, true);
    }
    function SurfaceSync() {
      useLayoutSurfaceSync();
      return null;
    }
    await using screen = await render(createElement(SurfaceSync));
    for (const threadRef of [first, later]) {
      expect(
        selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).isOpen,
      ).toBe(true);
      expect(
        selectThreadTerminalUiState(
          useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
          threadRef,
        ).terminalOpen,
      ).toBe(true);
      await act(() =>
        useLayoutStore
          .getState()
          .openTab(
            { kind: "chat", target: { kind: "server", threadRef } },
            { placement: "new-column" },
          ),
      );
      const restored = findLayoutSurfaceTabs(useLayoutStore.getState().layout, threadRef);
      expect(
        restored.map(({ tab }) => tab.content.kind === "surface" && tab.content.surfaceId).sort(),
      ).toEqual(["diff", "files", THREAD_TERMINAL_SURFACE_ID].sort());
      expect(
        restored.find(
          ({ tab }) => tab.content.kind === "surface" && tab.content.surfaceId === "diff",
        )?.pane.activeTabId,
      ).toBe(
        restored.find(
          ({ tab }) => tab.content.kind === "surface" && tab.content.surfaceId === "diff",
        )?.tab.id,
      );
      expect(selectFocusedTab(useLayoutStore.getState().layout)?.content).toEqual({
        kind: "chat",
        target: { kind: "server", threadRef },
      });
    }
    await act(() => {
      useRightPanelStore.getState().close(first);
      useTerminalUiStateStore.getState().setTerminalOpen(first, false);
      useLayoutStore.getState().focusTab(selectFocusedTab(useLayoutStore.getState().layout)!.id);
    });
    expect(findLayoutSurfaceTabs(useLayoutStore.getState().layout, first)).toEqual([]);
    await screen.unmount();
    await using _remounted = await render(createElement(SurfaceSync));
    expect(findLayoutSurfaceTabs(useLayoutStore.getState().layout, first)).toEqual([]);
    expect(useRightPanelStore.getState().byThreadKey[scopedThreadKey(first)]?.isOpen).toBe(false);
  });

  it("opens the diff where Settings puts the side pane and brings a hidden diff tab forward", async () => {
    using stack = new DisposableStack();
    const layout = useLayoutStore.getState().layout;
    const panels = useRightPanelStore.getState();
    const behavior = getLayoutBehavior();
    stack.defer(() => useLayoutStore.setState({ layout }));
    stack.defer(() => useRightPanelStore.setState(panels));
    stack.defer(() => useLayoutBehaviorStore.setState({ behavior }));
    useLayoutStore.setState({ layout: createLayoutState() });
    useRightPanelStore.setState({ byThreadKey: {} });
    const threadRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("diff-thread"));
    function SurfaceSync() {
      useLayoutSurfaceSync();
      return null;
    }
    await using _screen = await render(createElement(SurfaceSync));
    await act(() =>
      useLayoutStore.getState().openTab({ kind: "chat", target: { kind: "server", threadRef } }),
    );
    const chat = () => findThreadChat(useLayoutStore.getState().layout, threadRef)!;
    const diff = () =>
      findLayoutSurfaceTabs(useLayoutStore.getState().layout, threadRef).find(
        ({ tab }) => tab.content.kind === "surface" && tab.content.surfaceId === "diff",
      );
    const pressDiff = () =>
      act(() =>
        toggleThreadSurfaceTab(threadRef, "diff", () =>
          useRightPanelStore.getState().toggle(threadRef, "diff"),
        ),
      );

    await pressDiff();
    const columns = chat().workspace.columns;
    expect(columns.indexOf(diff()!.column)).toBe(columns.indexOf(chat().column) + 1);
    await pressDiff();
    expect(diff()).toBeUndefined();

    useLayoutBehaviorStore.setState({ behavior: { ...behavior, sidePanePlacement: "new-tab" } });
    await pressDiff();
    expect(diff()!.pane.id).toBe(chat().pane.id);
    await act(() => useLayoutStore.getState().focusTab(chat().tab.id));
    await pressDiff();
    expect(diff()!.pane.activeTabId).toBe(diff()!.tab.id);
    await pressDiff();
    expect(diff()).toBeUndefined();
  });

  it("spends a pane placement on an open that only shows an existing surface", async () => {
    using stack = new DisposableStack();
    const layout = useLayoutStore.getState().layout;
    const panels = useRightPanelStore.getState();
    stack.defer(() => useLayoutStore.setState({ layout }));
    stack.defer(() => useRightPanelStore.setState(panels));
    useLayoutStore.setState({ layout: createLayoutState() });
    useRightPanelStore.setState({ byThreadKey: {} });
    const threadRef = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("placed"));
    const other = scopeThreadRef(EnvironmentId.make("env"), ThreadId.make("other"));
    function SurfaceSync() {
      useLayoutSurfaceSync();
      return null;
    }
    await using _screen = await render(createElement(SurfaceSync));
    const surfacePane = (surfaceId: string) =>
      findLayoutSurfaceTabs(useLayoutStore.getState().layout, threadRef).find(
        ({ tab }) => tab.content.kind === "surface" && tab.content.surfaceId === surfaceId,
      )?.pane.id;
    await act(() => {
      useLayoutStore
        .getState()
        .openTab(
          { kind: "chat", target: { kind: "server", threadRef } },
          { placement: "new-column" },
        );
      useRightPanelStore.getState().open(threadRef, "diff");
      useLayoutStore
        .getState()
        .openTab(
          { kind: "chat", target: { kind: "server", threadRef: other } },
          { placement: "new-column" },
        );
    });
    const otherPaneId = findLayoutChatForThread(useLayoutStore.getState().layout, other)!.pane.id;
    expect(surfacePane("diff")).not.toBe(otherPaneId);
    await act(() => {
      requestLayoutSurfacePlacement(threadRef, { kind: "pane", paneId: otherPaneId });
      useRightPanelStore.getState().open(threadRef, "diff");
    });
    expect(surfacePane("diff")).not.toBe(otherPaneId);
    await act(() => useRightPanelStore.getState().open(threadRef, "files"));
    expect(surfacePane("files")).toBe(surfacePane("diff"));
  });

  it("starts drafts in the focused chat, launcher or surface project while the route stays elsewhere", async () => {
    using stack = new DisposableStack();
    const layout = useLayoutStore.getState().layout;
    const drafts = useComposerDraftStore.getState();
    stack.defer(() => useLayoutStore.setState({ layout }));
    stack.defer(() => useComposerDraftStore.setState(drafts));
    useLayoutStore.setState({ layout: createLayoutState() });
    const routeDraft = DraftId.make("route-draft");
    const focusedDraft = DraftId.make("focused-draft");
    const routeProject = scopeProjectRef(
      EnvironmentId.make("route"),
      ProjectId.make("route-project"),
    );
    const focusedProject = scopeProjectRef(
      EnvironmentId.make("focused"),
      ProjectId.make("focused-project"),
    );
    const threadRef = scopeThreadRef(focusedProject.environmentId, ThreadId.make("focused-thread"));
    useComposerDraftStore.getState().setProjectDraftThreadId(routeProject, routeDraft);
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(focusedProject, focusedDraft, { threadId: threadRef.threadId });
    const navigate = vi.fn<(request: { params: { draftId: DraftId } }) => Promise<void>>(
      async () => {},
    );
    const router = {
      state: {
        matches: [
          { routeId: "/_chat", pathname: "/draft/route-draft", params: { draftId: routeDraft } },
        ],
        location: { pathname: "/draft/route-draft", href: "/draft/route-draft", search: {} },
      },
      navigate,
    } as unknown as AnyRouter;
    stack.defer(installChatRouteCommands(router));
    const content: LayoutTabContent[] = [
      { kind: "chat", target: { kind: "draft", draftId: focusedDraft } },
      { kind: "launcher", id: "launcher", context: { kind: "draft", draftId: focusedDraft } },
      { kind: "surface", threadRef, surfaceId: "files" },
    ];
    for (const tab of content) {
      useLayoutStore.getState().openTab(tab);
      navigate.mockClear();
      pressNewLocalThread();
      await vi.waitFor(() => expect(navigate).toHaveBeenCalledOnce());
      const request = navigate.mock.calls[0]![0];
      expect(
        useComposerDraftStore.getState().getDraftSession(request.params.draftId),
      ).toMatchObject(focusedProject);
    }
  });

  it("stays out of the way off the chat route and under modal pages", () => {
    const { router, navigate } = routerAt([{ routeId: "__root__", pathname: "/pair" }]);
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    stack.defer(() => useThreadSelectionStore.getState().clearSelection());
    selectThread("env:thread-1");

    expect(pressEscape().defaultPrevented).toBe(false);

    navigate([...CHAT, { routeId: "/_chat/settings", pathname: "/settings" }]);
    expect(pressEscape().defaultPrevented).toBe(false);
    expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(1);

    navigate(CHAT);
    expect(pressEscape().defaultPrevented).toBe(true);
  });

  it("leaves browser shortcuts to the app unless the focused right panel shows a browser", () => {
    const { router } = routerAt(CHAT);
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const panel = document.createElement("div");
    panel.setAttribute("data-preview-panel-mode", "inline");
    const pullRequestTab = document.createElement("button");
    panel.append(pullRequestTab);
    document.body.append(panel);
    stack.defer(() => panel.remove());
    pullRequestTab.focus();

    for (const key of ["r", "l", "=", "+", "-", "0"])
      expect(pressMod(key).defaultPrevented).toBe(false);

    const browser = document.createElement("div");
    browser.setAttribute("data-preview-view", "");
    panel.append(browser);
    for (const key of ["r", "l", "=", "+", "-", "0"])
      expect(pressMod(key).defaultPrevented).toBe(true);
  });

  it("leaves Find unclaimed on Diff but routes it to Files and Browser on a thread", () => {
    const { router } = routerAt([
      ...CHAT,
      {
        routeId: "/_chat/$environmentId/$threadId",
        pathname: "/local/thread-1",
        params: { environmentId: "local", threadId: "thread-1" },
      },
    ]);
    using _scope = vi.spyOn(session, "readEnvironmentScope").mockReturnValue(true);
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    const actions: PreviewAction[] = [];
    stack.defer(subscribePreviewAction((action) => actions.push(action)));
    const panel = document.createElement("div");
    panel.setAttribute("data-preview-panel-mode", "inline");
    const tab = document.createElement("button");
    tab.textContent = "Diff";
    const files = document.createElement("div");
    files.setAttribute("data-panel-find-responder", "");
    files.hidden = true;
    panel.append(tab, files);
    document.body.append(panel);
    stack.defer(() => panel.remove());
    tab.focus();

    expect(pressMod("f").defaultPrevented).toBe(false);
    expect(actions).toEqual([]);

    tab.textContent = "Files";
    files.hidden = false;
    expect(pressMod("f").defaultPrevented).toBe(true);
    expect(actions.splice(0)).toEqual(["find"]);

    files.hidden = true;
    const browser = document.createElement("div");
    browser.setAttribute("data-preview-view", "");
    browser.tabIndex = 0;
    panel.append(browser);
    browser.focus();

    expect(pressMod("f").defaultPrevented).toBe(true);
    expect(actions).toEqual(["find"]);
  });

  it("runs New Local bindings conditioned on draftThreadRoute only on a draft", () => {
    const { router, navigate } = routerAt([
      ...CHAT,
      { routeId: "/_chat/draft/$draftId", pathname: "/draft/d1", params: { draftId: "d1" } },
    ]);
    const keybindings = compileResolvedKeybindingsConfig([
      { key: "mod+j", command: "chat.newLocal", when: "draftThreadRoute" },
    ]);
    const get = appAtomRegistry.get.bind(appAtomRegistry);
    using _keybindings = vi
      .spyOn(appAtomRegistry, "get")
      .mockImplementation(((atom: Parameters<typeof get>[0]) =>
        atom === primaryServerKeybindingsAtom ? keybindings : get(atom)) as typeof get);
    using startNewThread = vi
      .spyOn(chatThreadActions, "startNewThreadFromContext")
      .mockResolvedValue(true);
    using stack = new DisposableStack();
    stack.defer(installChatRouteCommands(router));
    (document.activeElement as HTMLElement | null)?.blur();

    expect(pressMod("j").defaultPrevented).toBe(true);
    expect(startNewThread).toHaveBeenCalledOnce();

    navigate([
      ...CHAT,
      {
        routeId: "/_chat/$environmentId/$threadId",
        pathname: "/local/thread-1",
        params: { environmentId: "local", threadId: "thread-1" },
      },
    ]);
    expect(pressMod("j").defaultPrevented).toBe(false);
    expect(startNewThread).toHaveBeenCalledOnce();
  });
});
