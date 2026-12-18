import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { botThreadId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { useBotPaneStore } from "../botPane";
import { selectActiveRightPanelSurface, useRightPanelStore } from "../rightPanelStore";
import { selectThreadRightPanelState } from "../rightPanelStore";
import { openLinkedThreadRead, openSideThread, resolveThreadOpenRoute } from "./sideChatPane";

const environmentId = EnvironmentId.make("environment:test");
const mainRef = scopeThreadRef(environmentId, ThreadId.make("main"));
const sideChatRef = scopeThreadRef(environmentId, ThreadId.make("side-chat"));

it("routes a side chat to its parent with the side chat tab active", () => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const route = resolveThreadOpenRoute(
    sideChatRef,
    { lineage: { sideChat: true, parentThreadId: mainRef.threadId } as never },
    false,
  );

  expect(route).toEqual(mainRef);
  expect(
    selectActiveRightPanelSurface(useRightPanelStore.getState().byThreadKey, mainRef)?.id,
  ).toBe("thread:side-chat");
  expect(
    resolveThreadOpenRoute(
      mainRef,
      { lineage: { sideChat: false, parentThreadId: null } as never },
      false,
    ),
  ).toBe(mainRef);
});

it("opens a side thread beside the thread the click was in, or in its place", () => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const navigated: unknown[] = [];
  const open = (
    input: Pick<Parameters<typeof openSideThread>[0], "threadRef" | "panelRef" | "intent">,
  ) => openSideThread({ ...input, navigate: (ref) => void navigated.push(ref) });
  const surfaces = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, mainRef).surfaces;

  expect(open({ threadRef: sideChatRef, panelRef: mainRef, intent: "primary" })).toBe("panel");
  expect(surfaces().map((surface) => surface.id)).toEqual(["thread:side-chat"]);
  expect(navigated).toEqual([]);

  expect(open({ threadRef: sideChatRef, panelRef: mainRef, intent: "alternate" })).toBe("main");
  expect(navigated).toEqual([sideChatRef]);

  // No panel shows a thread beside itself, of another environment, or where there is none.
  const elsewhere = scopeThreadRef(EnvironmentId.make("environment:other"), sideChatRef.threadId);
  expect(open({ threadRef: mainRef, panelRef: mainRef, intent: "panel" })).toBe("main");
  expect(open({ threadRef: elsewhere, panelRef: mainRef, intent: "panel" })).toBe("main");
  expect(open({ threadRef: sideChatRef, panelRef: null, intent: "panel" })).toBe("main");
  expect(navigated).toEqual([sideChatRef, mainRef, elsewhere, sideChatRef]);
  expect(surfaces()).toHaveLength(1);
});

it("opens subagents and linked threads in the main view and closes the bot pane when it is open", () => {
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  useBotPaneStore.setState({ open: true, creation: null });
  const botRef = scopeThreadRef(environmentId, botThreadId(environmentId));
  const navigated: unknown[] = [];
  const botSurfaces = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, botRef).surfaces;

  expect(
    openSideThread({
      threadRef: sideChatRef,
      panelRef: botRef,
      intent: "primary",
      navigate: (ref) => void navigated.push(ref),
    }),
  ).toBe("main");
  expect(useBotPaneStore.getState().open).toBe(false);
  expect(navigated).toEqual([sideChatRef]);
  expect(botSurfaces()).toEqual([]);

  useBotPaneStore.setState({ open: true, creation: null });
  const linkedNavigate = vi.fn();
  const linkedTarget = {
    viaEnvironmentId: environmentId,
    environmentId: EnvironmentId.make("environment:linked"),
    threadId: ThreadId.make("linked-thread"),
    label: "Remote",
    title: "Remote task",
  };
  openLinkedThreadRead({
    panelRef: botRef,
    target: linkedTarget,
    intent: "primary",
    navigate: linkedNavigate as never,
  });
  expect(useBotPaneStore.getState().open).toBe(false);
  expect(linkedNavigate).toHaveBeenCalledOnce();
  expect(botSurfaces()).toEqual([]);

  // Once the bot pane is closed, the full bot page mounts a right panel and hosts tabs normally.
  expect(
    openSideThread({
      threadRef: sideChatRef,
      panelRef: botRef,
      intent: "primary",
      navigate: (ref) => void navigated.push(ref),
    }),
  ).toBe("panel");
  expect(botSurfaces().map((surface) => surface.id)).toEqual(["thread:side-chat"]);
});
