import { describe, expect, it } from "@effect/vitest";

import {
  INITIAL_SIDEBAR_SELECTION_FSM,
  transitionSidebarSelection,
  validateSidebarSelectionInvariants,
  type SidebarSelectionEvent,
} from "./SidebarSelectionStateMachine.ts";
import { useThreadSelectionStore } from "~/threadSelectionStore";

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("SidebarSelectionStateMachine property invariants", () => {
  it("preserves invariants, newer selections across batch end, and empty selection mode across 500 seeded sequences", () => {
    const keys = ["k1", "k2", "k3", "k4", "k5"] as const;
    const rng = mulberry32(0x51deba2);

    for (let trial = 0; trial < 500; trial++) {
      let state = INITIAL_SIDEBAR_SELECTION_FSM;
      let toggledDuringBatch = new Set<string>();

      for (let step = 0; step < 30; step++) {
        const pick = rng();
        const key = keys[Math.floor(rng() * keys.length)]!;
        let event: SidebarSelectionEvent;

        if (pick < 0.1) {
          event = { type: "enter_selection" };
        } else if (pick < 0.35) {
          event = { type: "toggle", key };
        } else if (pick < 0.45) {
          const count = Math.floor(rng() * (keys.length + 1));
          event = { type: "select_all", keys: keys.slice(0, count) };
        } else if (pick < 0.52) {
          event = { type: "deselect_all" };
        } else if (pick < 0.6) {
          event = { type: "clear" };
        } else if (pick < 0.7) {
          event = { type: "set_permission", granted: rng() > 0.35 };
        } else if (pick < 0.78) {
          event = { type: "request_confirm", action: "delete" };
        } else if (pick < 0.83) {
          event = { type: "cancel_confirm" };
        } else if (pick < 0.91) {
          event = { type: "start_batch" };
        } else {
          const removed = new Set(keys.filter(() => rng() > 0.3));
          event = { type: "finish_batch", removedKeys: removed };
        }

        const prev = state;
        state = transitionSidebarSelection(prev, event);
        expect(validateSidebarSelectionInvariants(state)).toBe(true);

        if (
          event.type === "start_batch" &&
          prev.phase !== "executing" &&
          state.phase === "executing"
        ) {
          toggledDuringBatch = new Set();
        } else if (prev.phase === "executing" && event.type === "toggle") {
          if (state.selectedKeys.has(event.key)) {
            toggledDuringBatch.add(event.key);
          } else {
            toggledDuringBatch.delete(event.key);
          }
        } else if (
          prev.phase === "executing" &&
          (event.type === "select_all" || event.type === "deselect_all")
        ) {
          toggledDuringBatch = new Set(state.selectedKeys);
        } else if (prev.phase === "executing" && event.type === "finish_batch") {
          for (const preserved of toggledDuringBatch) {
            expect(state.selectedKeys.has(preserved)).toBe(true);
          }
          expect(state.phase).toBe("selecting");
          toggledDuringBatch = new Set();
        }

        if (
          event.type === "request_confirm" &&
          (!prev.permissionGranted || prev.phase === "confirming")
        ) {
          expect(state.confirmationAction).toBe(prev.confirmationAction);
        }
        if (
          event.type === "start_batch" &&
          (!prev.permissionGranted || prev.phase === "executing")
        ) {
          expect(state).toBe(prev);
        }
      }
    }
  });

  it("keeps empty selection mode open in useThreadSelectionStore after deselectAll and removeFromSelection", () => {
    const store = useThreadSelectionStore;
    store.getState().clearSelection();
    store.getState().enterSelectionMode(["t1", "t2"]);
    store.getState().removeFromSelection(["t1", "t2"]);
    expect(store.getState().selectionMode).toBe(true);
    expect(store.getState().selectedThreadKeys.size).toBe(0);
    store.getState().selectAll(["t3"]);
    expect([...store.getState().selectedThreadKeys]).toEqual(["t3"]);
    store.getState().deselectAll();
    expect(store.getState().selectionMode).toBe(true);
    expect(store.getState().selectedThreadKeys.size).toBe(0);
    store.getState().clearSelection();
  });
});
