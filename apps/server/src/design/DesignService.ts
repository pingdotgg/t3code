// A thread's design canvas: boards of static HTML the agent writes and the user arranges and edits.
import {
  DESIGN_BOARD_HTML_MAX_CHARS,
  DESIGN_BOARDS_PER_THREAD,
  type DesignBoard,
  DesignBoardId,
  type DesignEditTextInput,
  DesignError,
  type DesignMoveBoardInput,
  type DesignRemoveBoardInput,
  type DesignThreadEvent,
  type DesignThreadInput,
  type ThreadId,
} from "@t3tools/contracts";
import { MIN_BOARD_GAP, resolveBoardPosition } from "@t3tools/shared/designLayout";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { boardContentSecurityPolicy, replaceElementText, serveBoard } from "./designHtml.ts";
import * as DesignStore from "./DesignStore.ts";

type Change =
  | { readonly type: "upsert"; readonly board: DesignBoard }
  | { readonly type: "remove"; readonly threadId: ThreadId; readonly boardId: DesignBoardId };

export interface DesignWriteInput {
  readonly threadId: ThreadId;
  readonly boardId?: DesignBoardId | undefined;
  readonly title: string;
  readonly html: string;
  readonly width: number;
  readonly height: number;
  readonly x?: number | undefined;
  readonly y?: number | undefined;
  readonly baseRevision?: number | undefined;
}

export interface DesignEditInput {
  readonly threadId: ThreadId;
  readonly boardId: DesignBoardId;
  readonly baseRevision: number;
  readonly edits: ReadonlyArray<{ readonly oldText: string; readonly newText: string }>;
}

export interface ServedBoard {
  readonly html: string;
  readonly contentSecurityPolicy: string;
}

export interface DesignServiceShape {
  readonly listThread: (
    threadId: ThreadId,
  ) => Effect.Effect<ReadonlyArray<DesignBoard>, DesignError>;
  readonly subscribeThread: (
    input: DesignThreadInput,
  ) => Stream.Stream<DesignThreadEvent, DesignError>;
  readonly read: (
    threadId: ThreadId,
    boardId: DesignBoardId,
  ) => Effect.Effect<DesignStore.StoredBoard, DesignError>;
  /** Creates a board, or replaces one at `baseRevision`. */
  readonly write: (input: DesignWriteInput) => Effect.Effect<DesignBoard, DesignError>;
  /** Replaces snippets of a board's HTML, each found exactly once, at `baseRevision`. */
  readonly edit: (input: DesignEditInput) => Effect.Effect<DesignBoard, DesignError>;
  readonly editText: (input: DesignEditTextInput) => Effect.Effect<DesignBoard, DesignError>;
  readonly moveBoard: (input: DesignMoveBoardInput) => Effect.Effect<DesignBoard, DesignError>;
  readonly removeBoard: (input: DesignRemoveBoardInput) => Effect.Effect<void, DesignError>;
  /** The canvas copy with the bridge, or the board's own source for a download. */
  readonly serve: (
    threadId: ThreadId,
    boardId: DesignBoardId,
    as: "frame" | "source",
  ) => Effect.Effect<ServedBoard | null, DesignError>;
}

export class DesignService extends Context.Service<DesignService, DesignServiceShape>()(
  "t3/design/DesignService",
) {}

const slugOf = (title: string) =>
  title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40) || "board";

const freeBoardId = (title: string, boards: ReadonlyArray<DesignBoard>) => {
  const taken = new Set<string>(boards.map((board) => board.id));
  const base = slugOf(title);
  for (let suffix = 1; ; suffix++) {
    const candidate = suffix === 1 ? base : `${base}-${suffix}`;
    if (!taken.has(candidate)) return DesignBoardId.make(candidate);
  }
};

const rightOf = (boards: ReadonlyArray<DesignBoard>) =>
  boards.length === 0
    ? { x: 0, y: 0 }
    : {
        x: Math.max(...boards.map((board) => board.x + board.width)) + MIN_BOARD_GAP,
        y: Math.min(...boards.map((board) => board.y)),
      };

const staleRevision = (board: DesignBoard, baseRevision: number | undefined) =>
  new DesignError({
    problem:
      baseRevision === undefined
        ? `Board "${board.id}" already exists at revision ${board.revision}. Pass baseRevision to replace it, or omit boardId to add a new board.`
        : `Board "${board.id}" is at revision ${board.revision}, not ${baseRevision}; the user may have edited it. Read it again with design_read, then retry.`,
  });

const checkSize = (html: string) =>
  html.length > DESIGN_BOARD_HTML_MAX_CHARS
    ? Effect.fail(
        new DesignError({
          problem: `A board's HTML is limited to ${DESIGN_BOARD_HTML_MAX_CHARS} characters.`,
        }),
      )
    : Effect.void;

const applyEdits = Effect.fn("DesignService.applyEdits")(function* (
  html: string,
  edits: DesignEditInput["edits"],
) {
  let next = html;
  for (const [index, { oldText, newText }] of edits.entries()) {
    const at = oldText === "" ? -1 : next.indexOf(oldText);
    if (at === -1 || next.indexOf(oldText, at + 1) !== -1) {
      return yield* new DesignError({
        problem: `Edit ${index + 1}: oldText must appear exactly once in the board's HTML; it appears ${at === -1 ? "nowhere" : "more than once"}. No edit was applied.`,
      });
    }
    next = next.slice(0, at) + newText + next.slice(at + oldText.length);
  }
  return next;
});

const make = Effect.gen(function* () {
  const store = yield* DesignStore.DesignStore;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.unbounded<Change>();
  const writes = yield* Semaphore.make(1);

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const load = Effect.fn("DesignService.load")(function* (
    threadId: ThreadId,
    boardId: DesignBoardId,
  ) {
    const stored = yield* store.get(threadId, boardId);
    if (stored === null) {
      return yield* new DesignError({ problem: `This thread has no board "${boardId}".` });
    }
    return stored;
  });

  const save = Effect.fn("DesignService.save")(function* (stored: DesignStore.StoredBoard) {
    yield* store.put(stored);
    yield* PubSub.publish(changes, { type: "upsert", board: stored.board });
    return stored.board;
  });

  const revise = (
    threadId: ThreadId,
    boardId: DesignBoardId,
    change: (stored: DesignStore.StoredBoard) => Effect.Effect<string, DesignError>,
  ) =>
    writes.withPermits(1)(
      Effect.gen(function* () {
        const stored = yield* load(threadId, boardId);
        const html = yield* change(stored);
        yield* checkSize(html);
        return yield* save({
          board: { ...stored.board, revision: stored.board.revision + 1, updatedAt: yield* nowIso },
          html,
        });
      }),
    );

  const listThread: DesignServiceShape["listThread"] = (threadId) => store.listThread(threadId);

  const subscribeThread: DesignServiceShape["subscribeThread"] = (input) =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribed before the read, so a change in between still arrives.
        const subscription = yield* PubSub.subscribe(changes);
        const boards = yield* store.listThread(input.threadId);
        return Stream.concat(
          Stream.make({ type: "snapshot", boards } as const),
          Stream.fromSubscription(subscription).pipe(
            Stream.filter((change) =>
              change.type === "upsert"
                ? change.board.threadId === input.threadId
                : change.threadId === input.threadId,
            ),
            Stream.map((change): DesignThreadEvent =>
              change.type === "upsert"
                ? { type: "upsert", board: change.board }
                : { type: "remove", boardId: change.boardId },
            ),
          ),
        );
      }),
    );

  const write: DesignServiceShape["write"] = Effect.fn("DesignService.write")(function* (input) {
    yield* checkSize(input.html);
    return yield* writes.withPermits(1)(
      Effect.gen(function* () {
        const boards = yield* store.listThread(input.threadId);
        const existing =
          input.boardId === undefined
            ? undefined
            : boards.find((board) => board.id === input.boardId);
        const now = yield* nowIso;
        if (existing !== undefined) {
          if (input.baseRevision !== existing.revision) {
            return yield* staleRevision(existing, input.baseRevision);
          }
          const others = boards.filter((board) => board.id !== existing.id);
          const position = resolveBoardPosition(
            {
              x: input.x ?? existing.x,
              y: input.y ?? existing.y,
              width: input.width,
              height: input.height,
            },
            others,
            MIN_BOARD_GAP,
          );
          return yield* save({
            board: {
              ...existing,
              title: input.title,
              width: input.width,
              height: input.height,
              x: position.x,
              y: position.y,
              revision: existing.revision + 1,
              updatedAt: now,
            },
            html: input.html,
          });
        }
        if (boards.length >= DESIGN_BOARDS_PER_THREAD) {
          return yield* new DesignError({
            problem: `A canvas holds at most ${DESIGN_BOARDS_PER_THREAD} boards. Replace one instead.`,
          });
        }
        const place = rightOf(boards);
        const position = resolveBoardPosition(
          {
            x: input.x ?? place.x,
            y: input.y ?? place.y,
            width: input.width,
            height: input.height,
          },
          boards,
          MIN_BOARD_GAP,
        );
        return yield* save({
          board: {
            id: input.boardId ?? freeBoardId(input.title, boards),
            threadId: input.threadId,
            title: input.title,
            x: position.x,
            y: position.y,
            width: input.width,
            height: input.height,
            revision: 1,
            createdAt: now,
            updatedAt: now,
          },
          html: input.html,
        });
      }),
    );
  });

  const edit: DesignServiceShape["edit"] = Effect.fn("DesignService.edit")(function* (input) {
    return yield* revise(input.threadId, input.boardId, ({ board, html }) =>
      board.revision === input.baseRevision
        ? applyEdits(html, input.edits)
        : Effect.fail(staleRevision(board, input.baseRevision)),
    );
  });

  const editText: DesignServiceShape["editText"] = Effect.fn("DesignService.editText")(
    function* (input) {
      return yield* revise(input.threadId, input.boardId, ({ board, html }) => {
        if (board.revision !== input.revision) {
          return Effect.fail(
            new DesignError({ problem: "The board changed before your edit was saved." }),
          );
        }
        const result = replaceElementText(html, input.elementId, input.text);
        return result.ok
          ? Effect.succeed(result.source)
          : Effect.fail(new DesignError({ problem: result.problem }));
      });
    },
  );

  const moveBoard: DesignServiceShape["moveBoard"] = Effect.fn("DesignService.moveBoard")(
    function* (input) {
      return yield* writes.withPermits(1)(
        Effect.gen(function* () {
          const stored = yield* load(input.threadId, input.boardId);
          const others = (yield* store.listThread(input.threadId)).filter(
            (board) => board.id !== stored.board.id,
          );
          const position = resolveBoardPosition(
            {
              x: input.x,
              y: input.y,
              width: stored.board.width,
              height: stored.board.height,
            },
            others,
            MIN_BOARD_GAP,
          );
          return yield* save({
            ...stored,
            board: { ...stored.board, x: position.x, y: position.y, updatedAt: yield* nowIso },
          });
        }),
      );
    },
  );

  const removeBoard: DesignServiceShape["removeBoard"] = Effect.fn("DesignService.removeBoard")(
    function* (input) {
      yield* writes.withPermits(1)(store.remove(input.threadId, input.boardId));
      yield* PubSub.publish(changes, { type: "remove", ...input });
    },
  );

  const serve: DesignServiceShape["serve"] = Effect.fn("DesignService.serve")(
    function* (threadId, boardId, as) {
      const stored = yield* store.get(threadId, boardId);
      if (stored === null) return null;
      if (as === "source") {
        return { html: stored.html, contentSecurityPolicy: boardContentSecurityPolicy(null) };
      }
      const nonce = Buffer.from(yield* random.randomBytes(16)).toString("base64");
      return {
        html: serveBoard(stored.html, { revision: stored.board.revision, nonce }),
        contentSecurityPolicy: boardContentSecurityPolicy(nonce),
      };
    },
  );

  // A deleted thread's content is purged and never restored, so its canvas goes with it.
  yield* Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
    event.type === "thread.deleted"
      ? writes
          .withPermits(1)(store.removeThread(event.threadId))
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Could not delete a deleted thread's design boards", { cause }),
            ),
          )
      : Effect.void,
  ).pipe(
    Effect.catchCause((cause) => Effect.logWarning("Design cleanup stream failed", { cause })),
    Effect.forkScoped,
  );

  return DesignService.of({
    listThread,
    subscribeThread,
    read: load,
    write,
    edit,
    editText,
    moveBoard,
    removeBoard,
    serve,
  });
});

export const layer = Layer.effect(DesignService, make).pipe(Layer.provide(DesignStore.layer));
