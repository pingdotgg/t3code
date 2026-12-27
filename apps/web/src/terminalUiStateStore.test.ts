import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createMemoryStorage } from "./lib/storage";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "./terminalUiStateStore";
import { DEFAULT_THREAD_TERMINAL_HEIGHT, DEFAULT_THREAD_TERMINAL_ID } from "./types";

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
      { id: "group-terminal-2", terminalIds: ["terminal-2"] },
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
    const localStorage = createMemoryStorage();
    vi.stubGlobal("window", { localStorage });
    const openTab = async () => {
      vi.resetModules();
      return (await import("./terminalUiStateStore")).useTerminalUiStateStore;
    };
    const refA = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-A"));
    const refB = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-B"));
    const refC = scopeThreadRef(EnvironmentId.make("env-1"), ThreadId.make("thread-C"));
    const keyA = scopedThreadKey(refA);
    const keyB = scopedThreadKey(refB);
    const keyC = scopedThreadKey(refC);
    try {
      (await openTab()).getState().setTerminalOpen(refC, true);
      const first = await openTab();
      const second = await openTab();

      first.getState().setTerminalOpen(refA, true);
      first.getState().splitTerminal(refA, "terminal-2");
      first.getState().setTerminalHeight(refA, 420);
      first
        .getState()
        .reconcileTerminalIds(refA, [DEFAULT_THREAD_TERMINAL_ID, "terminal-2"], "snapshot-1");

      second.getState().setTerminalOpen(refB, true);

      const reloaded = (await openTab()).getState();
      expect(reloaded.terminalUiStateByThreadKey[keyA]).toMatchObject({
        terminalOpen: true,
        terminalHeight: 420,
        terminalGroups: [
          {
            id: `group-${DEFAULT_THREAD_TERMINAL_ID}`,
            terminalIds: [DEFAULT_THREAD_TERMINAL_ID, "terminal-2"],
          },
        ],
      });
      expect(reloaded.serverObservationsByThreadKey[keyA]).toEqual({
        ids: [DEFAULT_THREAD_TERMINAL_ID, "terminal-2"],
        snapshotId: "snapshot-1",
      });
      expect(reloaded.terminalUiStateByThreadKey[keyB]?.terminalOpen).toBe(true);
      expect(reloaded.terminalUiStateByThreadKey[keyC]?.terminalOpen).toBe(true);

      // Both tabs on one thread: the last change wins.
      first.getState().setTerminalHeight(refC, 360);
      second.getState().setTerminalHeight(refC, 500);
      expect((await openTab()).getState().terminalUiStateByThreadKey[keyC]?.terminalHeight).toBe(
        500,
      );

      using _failedRead = vi.spyOn(localStorage, "getItem").mockImplementationOnce(() => {
        throw new Error("Storage temporarily unavailable");
      });
      second.getState().setTerminalHeight(refB, 450);
      expect((await openTab()).getState().terminalUiStateByThreadKey[keyB]?.terminalHeight).toBe(
        DEFAULT_THREAD_TERMINAL_HEIGHT,
      );

      // Only the first tab ever held thread A's drawer.
      second.getState().removeTerminalUiState(refA);
      first.getState().setTerminalOpen(refC, false);
      const after = (await openTab()).getState();
      expect(after.terminalUiStateByThreadKey).not.toHaveProperty(keyA);
      expect(after.serverObservationsByThreadKey).not.toHaveProperty(keyA);
      expect(after.terminalUiStateByThreadKey[keyB]?.terminalHeight).toBe(450);
      expect(after.terminalUiStateByThreadKey[keyC]?.terminalOpen).toBe(false);

      // A failed removal write must not erase a drawer recreated before the next successful write.
      using _failedRemoveWrite = vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => {
        throw new Error("Storage temporarily unavailable");
      });
      second.getState().removeTerminalUiState(refB);
      second.getState().setTerminalOpen(refB, true);
      second.getState().setTerminalHeight(refB, 480);
      expect((await openTab()).getState().terminalUiStateByThreadKey[keyB]).toMatchObject({
        terminalOpen: true,
        terminalHeight: 480,
      });

      // Saving a changed drawer keeps its matching server observation so reconciliation can still
      // drop terminals the server stopped reporting.
      const seed = await openTab();
      seed.getState().setTerminalOpen(refA, true);
      seed.getState().splitTerminal(refA, "terminal-2");
      seed
        .getState()
        .reconcileTerminalIds(refA, [DEFAULT_THREAD_TERMINAL_ID, "terminal-2"], "snapshot-2");
      const tab1 = await openTab();
      const tab2 = await openTab();
      tab1.getState().reconcileTerminalIds(refA, [DEFAULT_THREAD_TERMINAL_ID], "snapshot-2");
      tab2.getState().setTerminalHeight(refA, 510);
      const reloadedAfterRace = await openTab();
      reloadedAfterRace
        .getState()
        .reconcileTerminalIds(refA, [DEFAULT_THREAD_TERMINAL_ID], "snapshot-2");
      expect(reloadedAfterRace.getState().terminalUiStateByThreadKey[keyA]?.terminalIds).toEqual([
        DEFAULT_THREAD_TERMINAL_ID,
      ]);
    } finally {
      vi.unstubAllGlobals();
      vi.resetModules();
    }
  });
});
