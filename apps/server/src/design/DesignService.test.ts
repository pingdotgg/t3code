import { describe, expect, it } from "@effect/vitest";
import { DesignBoardId, ThreadId } from "@t3tools/contracts";
import { MIN_BOARD_GAP, rectsCollide } from "@t3tools/shared/designLayout";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DesignService from "./DesignService.ts";
import * as DesignStore from "./DesignStore.ts";

const threadId = ThreadId.make("thread:design-layout");

const makeTestLayer = () => {
  const sqlite = SqlitePersistence.layerMemory;
  const storeLayer = DesignStore.layer.pipe(Layer.provide(sqlite));
  const serviceLayer = DesignService.layer.pipe(
    Layer.provide(sqlite),
    Layer.provide(
      Layer.mock(Orchestrator.OrchestratorV2)({
        streamDomainEvents: Stream.empty,
      }),
    ),
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  return Layer.merge(storeLayer, serviceLayer);
};

describe("DesignService layout enforcement", () => {
  it.effect("keeps auto-placement at MIN_BOARD_GAP and relocates explicit overlapping writes", () =>
    Effect.gen(function* () {
      const design = yield* DesignService.DesignService;
      const first = yield* design.write({
        threadId,
        title: "First",
        html: "<p>1</p>",
        width: 400,
        height: 300,
      });
      const autoPlaced = yield* design.write({
        threadId,
        title: "Auto",
        html: "<p>2</p>",
        width: 400,
        height: 300,
      });
      expect(autoPlaced.x).toBe(first.x + first.width + MIN_BOARD_GAP);
      expect(autoPlaced.y).toBe(first.y);

      const colliding = yield* design.write({
        threadId,
        title: "Explicit",
        html: "<p>3</p>",
        width: 400,
        height: 300,
        x: first.x + 100,
        y: first.y,
      });
      expect(rectsCollide(colliding, first, MIN_BOARD_GAP)).toBe(false);
      expect(rectsCollide(colliding, autoPlaced, MIN_BOARD_GAP)).toBe(false);

      const all = yield* design.listThread(threadId);
      const storedFirst = all.find((board) => board.id === first.id)!;
      const storedAuto = all.find((board) => board.id === autoPlaced.id)!;
      expect({ x: storedFirst.x, y: storedFirst.y }).toEqual({ x: first.x, y: first.y });
      expect({ x: storedAuto.x, y: storedAuto.y }).toEqual({ x: autoPlaced.x, y: autoPlaced.y });
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("relocates only the replaced board when its size grows into a neighbor", () =>
    Effect.gen(function* () {
      const design = yield* DesignService.DesignService;
      const left = yield* design.write({
        threadId,
        title: "Left",
        html: "<p>L</p>",
        width: 400,
        height: 300,
        x: 0,
        y: 0,
      });
      const right = yield* design.write({
        threadId,
        title: "Right",
        html: "<p>R</p>",
        width: 400,
        height: 300,
        x: 400 + MIN_BOARD_GAP,
        y: 0,
      });

      const grown = yield* design.write({
        threadId,
        boardId: left.id,
        baseRevision: left.revision,
        title: "Left grown",
        html: "<p>L2</p>",
        width: 600,
        height: 300,
      });

      expect(rectsCollide(grown, right, MIN_BOARD_GAP)).toBe(false);
      const all = yield* design.listThread(threadId);
      const storedRight = all.find((board) => board.id === right.id)!;
      expect({ x: storedRight.x, y: storedRight.y }).toEqual({ x: right.x, y: right.y });
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("resolves overlapping moveBoard requests without moving other boards", () =>
    Effect.gen(function* () {
      const design = yield* DesignService.DesignService;
      const a = yield* design.write({
        threadId,
        title: "A",
        html: "<p>A</p>",
        width: 400,
        height: 300,
        x: 0,
        y: 0,
      });
      const b = yield* design.write({
        threadId,
        title: "B",
        html: "<p>B</p>",
        width: 400,
        height: 300,
        x: 600,
        y: 0,
      });

      const moved = yield* design.moveBoard({
        threadId,
        boardId: b.id,
        x: 350,
        y: 0,
      });

      expect({ x: moved.x, y: moved.y }).toEqual({ x: 400 + MIN_BOARD_GAP, y: 0 });
      const all = yield* design.listThread(threadId);
      const storedA = all.find((board) => board.id === a.id)!;
      expect({ x: storedA.x, y: storedA.y }).toEqual({ x: 0, y: 0 });
    }).pipe(Effect.provide(makeTestLayer())),
  );

  it.effect("does not rewrite legacy overlapping boards on read", () =>
    Effect.gen(function* () {
      const store = yield* DesignStore.DesignStore;
      const design = yield* DesignService.DesignService;
      const now = "2026-01-01T00:00:00.000Z";
      yield* store.put({
        board: {
          id: DesignBoardId.make("legacy-a"),
          threadId,
          title: "Legacy A",
          x: 0,
          y: 0,
          width: 400,
          height: 300,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        },
        html: "<p>A</p>",
      });
      yield* store.put({
        board: {
          id: DesignBoardId.make("legacy-b"),
          threadId,
          title: "Legacy B",
          x: 20,
          y: 20,
          width: 400,
          height: 300,
          revision: 1,
          createdAt: now,
          updatedAt: now,
        },
        html: "<p>B</p>",
      });

      const listed = yield* design.listThread(threadId);
      expect(listed.map((board) => ({ id: board.id, x: board.x, y: board.y }))).toEqual([
        { id: "legacy-a", x: 0, y: 0 },
        { id: "legacy-b", x: 20, y: 20 },
      ]);
      const read = yield* design.read(threadId, DesignBoardId.make("legacy-b"));
      expect({ x: read.board.x, y: read.board.y }).toEqual({ x: 20, y: 20 });
    }).pipe(Effect.provide(makeTestLayer())),
  );
});
