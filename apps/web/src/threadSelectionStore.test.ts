import { ThreadId } from "@t3tools/contracts/baseSchemas";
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

    it("replaces the last range and keeps threads picked with Cmd-click", () => {
      const store = useThreadSelectionStore.getState();
      const rangeTo = (threadKey: ThreadId, ordered: readonly ThreadId[] = ORDERED) => {
        store.rangeSelectTo(threadKey, ordered, THREAD_B);
        return [...useThreadSelectionStore.getState().selectedThreadKeys].toSorted();
      };

      expect(rangeTo(THREAD_E)).toEqual([THREAD_B, THREAD_C, THREAD_D, THREAD_E]);
      expect(rangeTo(THREAD_C)).toEqual([THREAD_B, THREAD_C]);
      expect(rangeTo(THREAD_A)).toEqual([THREAD_A, THREAD_B]);

      store.clearSelection();
      store.toggleThread(THREAD_D);
      store.toggleThread(THREAD_B);
      expect(rangeTo(THREAD_E)).toEqual([THREAD_B, THREAD_C, THREAD_D, THREAD_E]);
      // E left the list while it was selected.
      expect(rangeTo(THREAD_C, [THREAD_A, THREAD_B, THREAD_C, THREAD_D])).toEqual([
        THREAD_B,
        THREAD_C,
        THREAD_D,
      ]);

      store.clearSelection();
      expect(rangeTo(THREAD_D)).toEqual([THREAD_B, THREAD_C, THREAD_D]);
      // The anchor left the list, so a new range starts at the clicked thread.
      expect(rangeTo(THREAD_C, [THREAD_A, THREAD_C, THREAD_D, THREAD_E])).toEqual([THREAD_C]);
      expect(rangeTo(THREAD_E, [THREAD_A, THREAD_C, THREAD_D, THREAD_E])).toEqual([
        THREAD_C,
        THREAD_D,
        THREAD_E,
      ]);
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
});
