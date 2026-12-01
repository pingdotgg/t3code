import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, render } from "../../test/render";
import { useRightPanelStore } from "../rightPanelStore";
import { useTerminalUiStateStore } from "../terminalUiStateStore";
import {
  createLayoutState,
  findLayoutSurfaceTabs,
  findLayoutTabByContent,
  THREAD_TERMINAL_SURFACE_ID,
} from "./layoutModel";
import { useLayoutStore } from "./layoutStore";
import {
  holdLayoutSurfacePlacement,
  openLayoutSurfaceAt,
  useLayoutSurfaceSync,
} from "./surfaceSync";

function SurfaceSync() {
  useLayoutSurfaceSync();
  return null;
}

const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("placed"));

function setup() {
  const layout = useLayoutStore.getState();
  const panel = useRightPanelStore.getState();
  const terminal = useTerminalUiStateStore.getState();
  useLayoutStore.setState({ layout: createLayoutState(), companionShares: {} });
  useRightPanelStore.setState({ byThreadKey: {} });
  useTerminalUiStateStore.setState({ terminalUiStateByThreadKey: {} });
  const chat = { kind: "chat", target: { kind: "server", threadRef } } as const;
  useLayoutStore.getState().openTab(chat);
  const chatPaneId = findLayoutTabByContent(useLayoutStore.getState().layout, chat)!.pane.id;
  return {
    chatPaneId,
    [Symbol.dispose]() {
      useLayoutStore.setState(layout);
      useRightPanelStore.setState(panel);
      useTerminalUiStateStore.setState(terminal);
    },
  };
}

function paneOf(surfaceId: string): string | undefined {
  return findLayoutSurfaceTabs(useLayoutStore.getState().layout, threadRef).find(
    (location) =>
      location.tab.content.kind === "surface" && location.tab.content.surfaceId === surfaceId,
  )?.pane.id;
}

function openSidePane(chatPaneId: string): string {
  useRightPanelStore.getState().open(threadRef, "files");
  const sidePaneId = paneOf("files")!;
  expect(sidePaneId).not.toBe(chatPaneId);
  return sidePaneId;
}

it("lands a surface added after an await where its open asked, past other opens and any delay", async () => {
  using state = setup();
  await using _screen = await render(<SurfaceSync />);
  const sidePaneId = openSidePane(state.chatPaneId);
  let addLater = () => {};
  openLayoutSurfaceAt(threadRef, { kind: "pane", paneId: state.chatPaneId }, () => {
    const place = holdLayoutSurfacePlacement(threadRef);
    addLater = () => place(() => useRightPanelStore.getState().openFile(threadRef, "src/late.ts"));
  });

  using _timers = fakeTimers();
  vi.advanceTimersByTime(30_000);
  useRightPanelStore.getState().open(threadRef, "diff");
  openLayoutSurfaceAt(threadRef, { kind: "below" }, () =>
    useTerminalUiStateStore.getState().setTerminalOpen(threadRef, true),
  );
  addLater();

  expect(paneOf("diff")).toBe(sidePaneId);
  expect([state.chatPaneId, sidePaneId]).not.toContain(paneOf(THREAD_TERMINAL_SURFACE_ID));
  expect(paneOf("file:src/late.ts")).toBe(state.chatPaneId);
});

it("drops a placement its open did not use instead of moving a later open", async () => {
  using state = setup();
  await using _screen = await render(<SurfaceSync />);
  const sidePaneId = openSidePane(state.chatPaneId);
  openLayoutSurfaceAt(threadRef, { kind: "pane", paneId: state.chatPaneId }, () => {});
  useRightPanelStore.getState().open(threadRef, "diff");

  expect(paneOf("diff")).toBe(sidePaneId);
});
