import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "./terminalUiStateStore";
import {
  layoutPaneRects,
  paneLayout,
  removePaneFromLayout,
  resolveTerminalPaneLayout,
  splitPaneLayout,
} from "./terminalPaneLayout";
import { DEFAULT_THREAD_TERMINAL_ID } from "./types";

const THREAD_ID = ThreadId.make("thread-1");
const THREAD_REF = scopeThreadRef("environment-a" as never, THREAD_ID);
const layout = () =>
  selectThreadTerminalUiState(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
    THREAD_REF,
  );

describe("terminalUiStateStore actions", () => {
  beforeEach(() => {
    useTerminalUiStateStore.persist.clearStorage();
    useTerminalUiStateStore.setState({
      terminalUiStateByThreadKey: {},
      serverObservationsByThreadKey: {},
      suppressedTerminalIdsByThreadKey: {},
    });
  });

  it("resets to default and clears persisted entry when closing the last terminal", () => {
    const store = useTerminalUiStateStore.getState();
    store.newTerminal(THREAD_REF, "terminal-only");
    store.closeTerminal(THREAD_REF, "terminal-only");

    expect(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey[scopedThreadKey(THREAD_REF)],
    ).toBeUndefined();
    expect(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        THREAD_REF,
      ).terminalIds,
    ).toEqual([]);
  });

  it("keeps a valid active terminal after closing an active split terminal", () => {
    const store = useTerminalUiStateStore.getState();
    store.splitTerminal(THREAD_REF, "terminal-2");
    store.splitTerminal(THREAD_REF, "terminal-3");
    store.closeTerminal(THREAD_REF, "terminal-3");

    const terminalUiState = selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      THREAD_REF,
    );
    expect(terminalUiState.activeTerminalId).toBe("terminal-2");
    expect(terminalUiState.terminalIds).toEqual(["terminal-2"]);
    expect(terminalUiState.terminalGroups).toEqual([
      { id: "group-terminal-2", terminalIds: ["terminal-2"], layout: paneLayout("terminal-2") },
    ]);
  });

  it("does not import a closed panel terminal from stale metadata", () => {
    const store = useTerminalUiStateStore.getState();
    store.newTerminal(THREAD_REF, "term-2");
    store.closeTerminal(THREAD_REF, "term-1");

    store.reconcileTerminalIds(THREAD_REF, ["term-1", "term-2"]);

    expect(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        THREAD_REF,
      ).terminalIds,
    ).toEqual(["term-2"]);

    store.newTerminal(THREAD_REF, "term-1");
    expect(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        THREAD_REF,
      ).terminalIds,
    ).toEqual(["term-2", "term-1"]);
  });

  it("drops terminals the server stops reporting but keeps ones it has not reported yet", () => {
    const store = useTerminalUiStateStore.getState();
    store.setTerminalOpen(THREAD_REF, true);
    store.newTerminal(THREAD_REF, "term-2");
    store.newTerminal(THREAD_REF, "term-3");
    const terminalIds = () =>
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        THREAD_REF,
      ).terminalIds;

    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID, "term-2"]);
    expect(terminalIds()).toEqual([DEFAULT_THREAD_TERMINAL_ID, "term-2", "term-3"]);

    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID]);
    expect(terminalIds()).toEqual([DEFAULT_THREAD_TERMINAL_ID, "term-3"]);
  });

  it("preserves a vertical split while the terminals reattach to a restarted server", () => {
    const store = useTerminalUiStateStore.getState();
    const firstSnapshot = "manager-1";
    const restartSnapshot = "manager-2";
    store.setTerminalOpen(THREAD_REF, true);
    store.splitTerminalVertical(THREAD_REF, "split");
    const beforeRestart = layout();

    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID, "split"], firstSnapshot);
    store.reconcileTerminalIds(THREAD_REF, [], restartSnapshot);
    expect(layout()).toEqual(beforeRestart);

    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], restartSnapshot);
    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID, "split"], restartSnapshot);
    expect(layout()).toEqual(beforeRestart);

    store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], restartSnapshot);
    expect(layout().terminalIds).toEqual([DEFAULT_THREAD_TERMINAL_ID]);
  });

  it.each([["unmounts right after the close", false]])(
    "keeps a reopened terminal when the drawer %s",
    (_case, staleReconcile) => {
      const store = useTerminalUiStateStore.getState();
      store.setTerminalOpen(THREAD_REF, true);
      store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], "manager-1");
      store.closeTerminal(THREAD_REF, DEFAULT_THREAD_TERMINAL_ID);
      if (staleReconcile) {
        store.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], "manager-1");
      }
      // The drawer is gone now, so nothing reconciles the server dropping the terminal.
      store.ensureTerminal(THREAD_REF, DEFAULT_THREAD_TERMINAL_ID, { open: true });
      store.reconcileTerminalIds(THREAD_REF, [], "manager-1");

      expect(layout().terminalOpen).toBe(true);
      expect(layout().terminalIds).toEqual([DEFAULT_THREAD_TERMINAL_ID]);
    },
  );

  it("keeps the terminal drawers another browser tab saved or removed after this tab loaded", async () => {
    vi.stubGlobal("window", { localStorage: createMemoryStorage() });
    const openTab = async () => {
      vi.resetModules();
      return (await import("./terminalUiStateStore")).useTerminalUiStateStore;
    };
    const refB = scopeThreadRef(EnvironmentId.make("environment-a"), ThreadId.make("thread-2"));
    const saved = async (ref: typeof THREAD_REF) =>
      (await openTab()).getState().terminalUiStateByThreadKey[scopedThreadKey(ref)];
    try {
      const first = await openTab();
      const second = await openTab();
      first.getState().setTerminalOpen(THREAD_REF, true);
      first.getState().splitTerminal(THREAD_REF, "terminal-2");
      first.getState().setTerminalHeight(THREAD_REF, 420);
      second.getState().setTerminalOpen(refB, true);
      expect(await saved(THREAD_REF)).toMatchObject({
        terminalHeight: 420,
        terminalIds: [DEFAULT_THREAD_TERMINAL_ID, "terminal-2"],
      });
      expect((await saved(refB))?.terminalOpen).toBe(true);

      // The second tab never held this thread's drawer.
      second.getState().removeTerminalUiState(THREAD_REF);
      expect(await saved(THREAD_REF)).toBeUndefined();
      expect((await saved(refB))?.terminalOpen).toBe(true);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });

  it.each(["the closing tab", "the tab with the older listing"])(
    "drops a closed terminal after a reload when %s saved last",
    async (last) => {
      vi.stubGlobal("window", { localStorage: createMemoryStorage() });
      const openTab = async () => {
        vi.resetModules();
        return (await import("./terminalUiStateStore")).useTerminalUiStateStore;
      };
      const both = [DEFAULT_THREAD_TERMINAL_ID, "terminal-2"];
      try {
        const seed = (await openTab()).getState();
        seed.setTerminalOpen(THREAD_REF, true);
        seed.splitTerminal(THREAD_REF, "terminal-2");
        seed.reconcileTerminalIds(THREAD_REF, both, "snapshot-1");
        const closing = (await openTab()).getState();
        const stale = (await openTab()).getState();

        closing.closeTerminal(THREAD_REF, "terminal-2");
        if (last === "the closing tab") stale.setTerminalHeight(THREAD_REF, 510);
        // The server confirms the close. The drawer already matches, so only the listing changes.
        closing.reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], "snapshot-1");
        if (last !== "the closing tab") stale.setTerminalHeight(THREAD_REF, 510);

        const reloaded = await openTab();
        reloaded
          .getState()
          .reconcileTerminalIds(THREAD_REF, [DEFAULT_THREAD_TERMINAL_ID], "snapshot-1");
        expect(
          reloaded.getState().terminalUiStateByThreadKey[scopedThreadKey(THREAD_REF)],
        ).toMatchObject({ terminalHeight: 510, terminalIds: [DEFAULT_THREAD_TERMINAL_ID] });
      } finally {
        vi.unstubAllGlobals();
        vi.resetModules();
      }
    },
  );
});

describe("terminalPaneLayout", () => {
  it("nests a split in the other direction at the active pane only", () => {
    const stacked = splitPaneLayout(paneLayout("t1"), "t1", "t2", "vertical");
    const nested = splitPaneLayout(stacked, "t2", "t3", "horizontal");
    expect(nested).toEqual({
      kind: "split",
      direction: "vertical",
      children: [
        paneLayout("t1"),
        { kind: "split", direction: "horizontal", children: [paneLayout("t2"), paneLayout("t3")] },
      ],
    });
    expect(layoutPaneRects(nested)).toEqual([
      { terminalId: "t1", left: 0, top: 0, width: 1, height: 0.5 },
      { terminalId: "t2", left: 0, top: 0.5, width: 0.5, height: 0.5 },
      { terminalId: "t3", left: 0.5, top: 0.5, width: 0.5, height: 0.5 },
    ]);
  });

  it("appends an equal sibling when splitting again in the same direction", () => {
    const layout = splitPaneLayout(paneLayout("t1"), "t1", "t2", "horizontal");
    expect(splitPaneLayout(layout, "t1", "t3", "horizontal")).toEqual({
      kind: "split",
      direction: "horizontal",
      children: [paneLayout("t1"), paneLayout("t3"), paneLayout("t2")],
    });
  });

  it("collapses a nested split to its remaining pane when one closes", () => {
    const nested = splitPaneLayout(
      splitPaneLayout(paneLayout("t1"), "t1", "t2", "vertical"),
      "t2",
      "t3",
      "horizontal",
    );
    expect(removePaneFromLayout(nested, "t3")).toEqual(
      splitPaneLayout(paneLayout("t1"), "t1", "t2", "vertical"),
    );
    expect(removePaneFromLayout(paneLayout("t1"), "t1")).toBeNull();
  });

  it("rebuilds a flat layout when a persisted tree does not match the group's ids", () => {
    const duplicated = {
      kind: "split",
      direction: "horizontal",
      children: [paneLayout("t1"), paneLayout("t1")],
    };
    expect(resolveTerminalPaneLayout(duplicated, ["t1", "t2"], "vertical")).toEqual({
      kind: "split",
      direction: "vertical",
      children: [paneLayout("t1"), paneLayout("t2")],
    });
  });
});
