import { ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import { useThreadSelectionStore } from "./threadSelectionStore";

const THREAD_A = ThreadId.make("thread-a");
const THREAD_B = ThreadId.make("thread-b");
const THREAD_C = ThreadId.make("thread-c");
const THREAD_D = ThreadId.make("thread-d");
const THREAD_E = ThreadId.make("thread-e");

const ORDERED = [THREAD_A, THREAD_B, THREAD_C, THREAD_D, THREAD_E] as const;

describe("threadSelectionStore", () => {
  beforeEach(() => {
    useThreadSelectionStore.getState().clearSelection();
  });

  describe("starting from the open thread", () => {
    it("Cmd-click and Shift-click select the same threads", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_C, THREAD_B);
      store.toggleThread(THREAD_D, THREAD_B);
      const toggled = [...useThreadSelectionStore.getState().selectedThreadKeys].toSorted();

      store.clearSelection();
      store.rangeSelectTo(THREAD_D, ORDERED, THREAD_B);
      const ranged = [...useThreadSelectionStore.getState().selectedThreadKeys].toSorted();

      expect(toggled).toEqual([THREAD_B, THREAD_C, THREAD_D]);
      expect(ranged).toEqual(toggled);
    });
  });

  describe("rangeSelectTo", () => {
    it("preserves previously selected threads outside the range", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_A);
      store.toggleThread(THREAD_B);

      store.rangeSelectTo(THREAD_D, ORDERED);

      const state = useThreadSelectionStore.getState();
      expect(state.selectedThreadKeys.has(THREAD_A)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_B)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_C)).toBe(true);
      expect(state.selectedThreadKeys.has(THREAD_D)).toBe(true);
      expect(state.selectedThreadKeys.size).toBe(4);
    });

    it("does not reselect a thread that Cmd-click deselected", () => {
      const store = useThreadSelectionStore.getState();
      store.toggleThread(THREAD_E, THREAD_A);
      store.toggleThread(THREAD_E, THREAD_A);

      store.rangeSelectTo(THREAD_C, ORDERED, THREAD_A);

      expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual([
        THREAD_A,
        THREAD_C,
      ]);
    });
  });

  describe("selectionMode", () => {
    it("enters selection mode without implicitly adding the open thread on toggle or range", () => {
      const store = useThreadSelectionStore.getState();
      store.enterSelectionMode();
      expect(useThreadSelectionStore.getState().selectionMode).toBe(true);
      expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0);

      store.toggleThread(THREAD_C, THREAD_A);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([THREAD_C]);

      store.deselectAll();
      expect(useThreadSelectionStore.getState().selectionMode).toBe(true);
      expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0);

      store.rangeSelectTo(THREAD_D, ORDERED, THREAD_A);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([THREAD_D]);
    });

    it("supports enterSelectionMode with initial keys, selectAll, and clearSelection", () => {
      const store = useThreadSelectionStore.getState();
      store.enterSelectionMode([THREAD_B, THREAD_D]);
      expect(useThreadSelectionStore.getState().selectionMode).toBe(true);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys].toSorted()).toEqual([
        THREAD_B,
        THREAD_D,
      ]);

      store.selectAll(ORDERED);
      expect([...useThreadSelectionStore.getState().selectedThreadKeys]).toEqual([...ORDERED]);

      store.clearSelection();
      expect(useThreadSelectionStore.getState().selectionMode).toBe(false);
      expect(useThreadSelectionStore.getState().selectedThreadKeys.size).toBe(0);
      expect(useThreadSelectionStore.getState().anchorThreadKey).toBeNull();
    });
  });
});
