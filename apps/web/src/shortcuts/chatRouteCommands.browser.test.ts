import { compileResolvedKeybindingsConfig } from "@t3tools/shared/keybindings";
import type { AnyRouter } from "@tanstack/react-router";
import { describe, expect, it, vi } from "vite-plus/test";

import { subscribePreviewAction, type PreviewAction } from "../components/preview/previewActionBus";
import { startPopoutWindow } from "../components/ThreadPopoutHost";
import * as chatThreadActions from "../lib/chatThreadActions";
import { isMacPlatform } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { primaryServerKeybindingsAtom } from "../state/server";
import * as session from "../state/session";
import { useThreadSelectionStore } from "../threadSelectionStore";
import { installChatRouteCommands } from "./chatRouteCommands";
import { hasCommandForKeyDown } from "./dispatcher";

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
  const state = {
    matches,
    get location() {
      return { pathname: this.matches.at(-1)?.pathname ?? "/" };
    },
  };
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

function pressMod(
  key: string,
  options?: { readonly repeat?: boolean; readonly view?: Window },
): KeyboardEvent {
  const view = options?.view ?? window;
  const mac = isMacPlatform(navigator.platform);
  const KeyboardEventCtor = (view as typeof window).KeyboardEvent;
  const event = new KeyboardEventCtor("keydown", {
    key,
    metaKey: mac,
    ctrlKey: !mac,
    repeat: options?.repeat ?? false,
    cancelable: true,
    bubbles: true,
  });
  view.document.activeElement?.dispatchEvent(event);
  return event;
}

function selectThread(threadKey: string) {
  useThreadSelectionStore.getState().clearSelection();
  useThreadSelectionStore.getState().toggleThread(threadKey);
}

describe("chat route commands", () => {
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

    for (const key of ["r", "l", "=", "+", "-", "0"]) {
      const event = pressMod(key);
      expect(event.defaultPrevented).toBe(false);
      // A widget that asks first, such as the terminal, must not give up a key nothing will run.
      expect(hasCommandForKeyDown(event)).toBe(false);
    }

    const browser = document.createElement("div");
    browser.setAttribute("data-preview-view", "");
    panel.append(browser);
    for (const key of ["r", "l", "=", "+", "-", "0"])
      expect(pressMod(key).defaultPrevented).toBe(true);
  });

  it("consumes repeated preview refresh shortcuts without dispatching extra refreshes", () => {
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
    const addressInput = document.createElement("input");
    const browser = document.createElement("div");
    browser.setAttribute("data-preview-view", "");
    panel.append(addressInput, browser);
    document.body.append(panel);
    stack.defer(() => panel.remove());
    addressInput.focus();

    expect(pressMod("r").defaultPrevented).toBe(true);
    expect(actions).toEqual(["refresh"]);

    expect(pressMod("r", { repeat: true }).defaultPrevented).toBe(true);
    expect(actions).toEqual(["refresh"]);

    expect(pressMod("r").defaultPrevented).toBe(true);
    expect(actions).toEqual(["refresh", "refresh"]);
  });

  it("consumes repeated preview refresh shortcuts in a thread pop-out without extra refreshes", () => {
    const frame = document.createElement("iframe");
    document.body.append(frame);
    const popout = frame.contentWindow as Window & typeof globalThis;
    using stack = new DisposableStack();
    stack.defer(() => frame.remove());
    stack.defer(startPopoutWindow(popout));
    const actions: PreviewAction[] = [];
    stack.defer(subscribePreviewAction((action) => actions.push(action), popout));

    // React portals create elements in the main document before mounting them into the pop-out.
    const panel = document.createElement("div");
    panel.setAttribute("data-preview-panel-mode", "inline");
    const addressInput = document.createElement("input");
    const browser = document.createElement("div");
    browser.setAttribute("data-preview-view", "");
    panel.append(addressInput, browser);
    popout.document.body.append(panel);
    addressInput.focus();

    expect(pressMod("r", { view: popout }).defaultPrevented).toBe(true);
    expect(actions).toEqual(["refresh"]);

    expect(pressMod("r", { repeat: true, view: popout }).defaultPrevented).toBe(true);
    expect(actions).toEqual(["refresh"]);

    expect(pressMod("r", { view: popout }).defaultPrevented).toBe(true);
    expect(actions).toEqual(["refresh", "refresh"]);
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
