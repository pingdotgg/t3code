import { describe, expect, it } from "vite-plus/test";

import {
  type BoardRect,
  type LayoutBoard,
  MIN_BOARD_GAP,
  planBoardMoves,
  rectsCollide,
  resolveBoardPosition,
  snapBoardPosition,
  tidyBoardLayout,
} from "./designLayout.ts";

const board = (id: string, x: number, y: number, width = 400, height = 300): LayoutBoard => ({
  id,
  x,
  y,
  width,
  height,
});

const assertPairwiseClear = (rects: ReadonlyArray<BoardRect>, gap = MIN_BOARD_GAP) => {
  for (let i = 0; i < rects.length; i++) {
    for (let j = i + 1; j < rects.length; j++) {
      expect(rectsCollide(rects[i]!, rects[j]!, gap)).toBe(false);
    }
  }
};

describe("designLayout", () => {
  describe("rectsCollide", () => {
    it("treats boards closer than MIN_BOARD_GAP as colliding and boards at the gap as clear", () => {
      const a: BoardRect = { x: 0, y: 0, width: 400, height: 300 };
      expect(rectsCollide(a, { x: 400, y: 0, width: 400, height: 300 })).toBe(true);
      expect(rectsCollide(a, { x: 400 + MIN_BOARD_GAP - 1, y: 0, width: 400, height: 300 })).toBe(
        true,
      );
      expect(rectsCollide(a, { x: 400 + MIN_BOARD_GAP, y: 0, width: 400, height: 300 })).toBe(
        false,
      );
      expect(rectsCollide(a, { x: 0, y: 300 + MIN_BOARD_GAP, width: 400, height: 300 })).toBe(
        false,
      );
      expect(
        rectsCollide(a, {
          x: 400 + MIN_BOARD_GAP - 1,
          y: 300 + MIN_BOARD_GAP,
          width: 100,
          height: 100,
        }),
      ).toBe(false);
    });
  });

  describe("resolveBoardPosition", () => {
    it("keeps a free position unchanged and normalizes fractional or negative-zero inputs", () => {
      const existing: ReadonlyArray<BoardRect> = [{ x: 0, y: 0, width: 400, height: 300 }];
      const freeX = 400 + MIN_BOARD_GAP + 50;
      expect(
        resolveBoardPosition({ x: freeX + 0.4, y: -0.2, width: 400, height: 300 }, existing),
      ).toEqual({ x: freeX, y: 0 });
    });

    it("pushes a colliding request to the nearest free edge deterministically", () => {
      const existing: ReadonlyArray<BoardRect> = [{ x: 0, y: 0, width: 400, height: 300 }];
      expect(resolveBoardPosition({ x: 350, y: 0, width: 400, height: 300 }, existing)).toEqual({
        x: 400 + MIN_BOARD_GAP,
        y: 0,
      });

      expect(resolveBoardPosition({ x: 0, y: 0, width: 400, height: 300 }, existing)).toEqual({
        x: 0,
        y: 300 + MIN_BOARD_GAP,
      });

      expect(
        resolveBoardPosition({ x: 0, y: 0, width: 400, height: 400 }, [
          { x: 0, y: 0, width: 400, height: 400 },
        ]),
      ).toEqual({ x: 400 + MIN_BOARD_GAP, y: 0 });
    });

    it("escapes a packed cluster of up to 40 boards regardless of obstacle order", () => {
      const cluster: Array<BoardRect> = [];
      for (let row = 0; row < 5; row++) {
        for (let col = 0; col < 8; col++) {
          cluster.push({
            x: col * (300 + MIN_BOARD_GAP),
            y: row * (200 + MIN_BOARD_GAP),
            width: 300,
            height: 200,
          });
        }
      }
      const requested: BoardRect = { x: 700, y: 400, width: 300, height: 200 };
      const forward = resolveBoardPosition(requested, cluster);
      const reversed = resolveBoardPosition(requested, [...cluster].reverse());

      expect(forward).toEqual(reversed);
      assertPairwiseClear([...cluster, { ...requested, ...forward }]);
    });

    it("stays inside canvas coordinate extents near the boundary", () => {
      const edge: ReadonlyArray<BoardRect> = [{ x: 999_800, y: 0, width: 400, height: 300 }];
      const resolved = resolveBoardPosition({ x: 1_000_050, y: 0, width: 400, height: 300 }, edge);
      expect(resolved.x).toBeLessThanOrEqual(1_000_000);
      expect(resolved.x).toBeGreaterThanOrEqual(-1_000_000);
      expect(resolved.y).toBeLessThanOrEqual(1_000_000);
      expect(resolved.y).toBeGreaterThanOrEqual(-1_000_000);
      expect(
        rectsCollide({ x: resolved.x, y: resolved.y, width: 400, height: 300 }, edge[0]!),
      ).toBe(false);
    });
  });

  describe("snapBoardPosition", () => {
    it("snaps edges within threshold and returns guide spans covering aligned boards", () => {
      const other: BoardRect = { x: 0, y: 0, width: 400, height: 300 };
      const result = snapBoardPosition({ x: 500, y: 6, width: 400, height: 200 }, [other], 10);
      expect(result).toEqual({
        x: 500,
        y: 0,
        guides: [{ orientation: "horizontal", position: 0, start: 0, end: 900 }],
      });
    });

    it("snaps centers for differently sized boards and emits a center guide", () => {
      const other: BoardRect = { x: 0, y: 0, width: 400, height: 300 };
      const result = snapBoardPosition({ x: 105, y: 400, width: 200, height: 300 }, [other], 8);
      expect(result).toEqual({
        x: 100,
        y: 400,
        guides: [{ orientation: "vertical", position: 200, start: 0, end: 700 }],
      });
    });

    it("emits framing edge guides without a redundant center guide when both edges match", () => {
      const other: BoardRect = { x: 0, y: 0, width: 400, height: 300 };
      const result = snapBoardPosition({ x: 4, y: 400, width: 400, height: 300 }, [other], 8);
      expect(result).toEqual({
        x: 0,
        y: 400,
        guides: [
          { orientation: "vertical", position: 0, start: 0, end: 700 },
          { orientation: "vertical", position: 400, start: 0, end: 700 },
        ],
      });
    });

    it("does not snap past the threshold", () => {
      const other: BoardRect = { x: 0, y: 0, width: 400, height: 300 };
      const result = snapBoardPosition({ x: 500, y: 12, width: 400, height: 200 }, [other], 8);
      expect(result).toEqual({ x: 500, y: 12, guides: [] });
    });
  });

  describe("tidyBoardLayout & planBoardMoves", () => {
    it("orders overlapping boards in reading order, wraps rows, and is idempotent", () => {
      const messy = [
        board("c", 500, 12, 1440, 900),
        board("a", 100, 0, 1440, 900),
        board("b", 120, 40, 1440, 900),
        board("d", 100, 500, 1440, 900),
      ];
      const laidOut = tidyBoardLayout(messy);
      expect(laidOut).toEqual([
        { id: "a", x: 100, y: 0 },
        { id: "b", x: 100 + 1440 + MIN_BOARD_GAP, y: 0 },
        { id: "c", x: 100, y: 900 + MIN_BOARD_GAP },
        { id: "d", x: 100 + 1440 + MIN_BOARD_GAP, y: 900 + MIN_BOARD_GAP },
      ]);

      const applied = messy.map((item) => {
        const target = laidOut.find((entry) => entry.id === item.id)!;
        return { ...item, x: target.x, y: target.y };
      });
      assertPairwiseClear(applied);
      expect(tidyBoardLayout(applied)).toEqual(laidOut);
    });

    it("plans collision-free sequential moves even when targets swap or cycle", () => {
      const stride = 400 + MIN_BOARD_GAP;
      const initial = [
        board("a", 0, 0, 400, 300),
        board("b", stride, 0, 400, 300),
        board("c", stride * 2, 0, 400, 300),
      ];
      const targets = [
        { id: "a", x: stride, y: 0 },
        { id: "b", x: stride * 2, y: 0 },
        { id: "c", x: 0, y: 0 },
      ];
      const steps = planBoardMoves(initial, targets);
      expect(steps.length).toBeGreaterThan(0);

      const state = new Map(initial.map((item) => [item.id, item]));
      for (const step of steps) {
        const moving = state.get(step.id)!;
        const others = [...state.values()].filter((item) => item.id !== step.id);
        const resolved = resolveBoardPosition(
          { x: step.x, y: step.y, width: moving.width, height: moving.height },
          others,
        );
        expect(resolved).toEqual({ x: step.x, y: step.y });
        state.set(step.id, { ...moving, x: resolved.x, y: resolved.y });
      }

      for (const target of targets) {
        const final = state.get(target.id)!;
        expect({ x: final.x, y: final.y }).toEqual({ x: target.x, y: target.y });
      }
      assertPairwiseClear([...state.values()]);
    });

    it("untangles overlapping boards in sequential server-safe moves", () => {
      const overlapping = [
        board("a", 0, 0, 400, 300),
        board("b", 120, 10, 400, 300),
        board("c", 240, 20, 400, 300),
        board("d", 360, 30, 400, 300),
      ];
      const targets = tidyBoardLayout(overlapping);
      const steps = planBoardMoves(overlapping, targets);

      const state = new Map(overlapping.map((item) => [item.id, item]));
      for (const step of steps) {
        const moving = state.get(step.id)!;
        const others = [...state.values()].filter((item) => item.id !== step.id);
        const resolved = resolveBoardPosition(
          { x: step.x, y: step.y, width: moving.width, height: moving.height },
          others,
        );
        expect(resolved).toEqual({ x: step.x, y: step.y });
        state.set(step.id, { ...moving, x: resolved.x, y: resolved.y });
      }

      assertPairwiseClear([...state.values()]);
    });

    it("returns zero moves when boards are already tidy", () => {
      const clean = [board("a", 0, 0, 400, 300), board("b", 400 + MIN_BOARD_GAP, 0, 400, 300)];
      const targets = tidyBoardLayout(clean);
      expect(planBoardMoves(clean, targets)).toEqual([]);
    });
  });
});
