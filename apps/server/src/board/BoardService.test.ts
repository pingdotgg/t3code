import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type BoardCardAddInput,
  type BoardColumnId,
  IssueTrackerKind,
  ProjectId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as IssueService from "../issue/IssueService.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as BoardService from "./BoardService.ts";

const projectId = ProjectId.make("project:board");
const actor = { createdBy: "user", creationSource: "web" } as const;

const issue = (key: string): BoardCardAddInput => ({
  projectId,
  tracker: IssueTrackerKind.make("github"),
  scope: "owner/repo",
  key,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
  url: `https://github.com/owner/repo/issues/${key}`,
});

const provideBoard = Effect.provide(
  BoardService.layer.pipe(
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(IssueService.IssueService)({}),
        Layer.mock(ThreadLaunch.ThreadLaunchService)({}),
        Layer.mock(ThreadManagement.ThreadManagementService)({}),
        Layer.mock(ThreadIssueService.ThreadIssueService)({}),
        Layer.mock(ProjectService.ProjectService)({ getById: () => Effect.succeedNone }),
        Layer.mock(ServerSettings.ServerSettingsService)({}),
        Layer.mock(ProviderRegistry.ProviderRegistry)({}),
        Layer.mock(GitVcsDriver.GitVcsDriver)({}),
      ),
    ),
  ),
);

it.effect("get creates six default columns", () =>
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const { columns } = yield* board.get(projectId);
    assert.deepEqual(
      columns.map((column) => column.name),
      ["Backlog", "Todo", "In progress", "Review", "QA", "Done"],
    );
    assert.equal(columns[2]?.instruction, "Implement this issue.");
    assert.equal(columns[0]?.instruction, null);
    assert.equal(columns[0]?.sessionMode, "new");
  }).pipe(provideBoard),
);

it.effect("addCard twice for one issue fails", () =>
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    yield* board.addCard(issue("1"));
    const error = yield* board.addCard(issue("1")).pipe(Effect.flip);
    assert.equal(error._tag, "BoardError");
  }).pipe(provideBoard),
);

it.effect("moveCard to another column reindexes positions", () =>
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    yield* board.addCard(issue("1"));
    yield* board.addCard(issue("2"));
    const added = yield* board.addCard(issue("3"));
    const [first, second, third] = added.cards;
    const target = added.columns[1]!;
    yield* board.moveCard(
      { projectId, id: second!.id, columnId: target.id, position: 0, undoable: false },
      actor,
    );
    const after = yield* board.get(projectId);
    const inColumn = (columnId: string) =>
      after.cards
        .filter((card) => card.columnId === columnId)
        .map((card) => [card.id, card.position]);
    assert.deepEqual(inColumn(first!.columnId), [
      [first!.id, 0],
      [third!.id, 1],
    ]);
    assert.deepEqual(inColumn(target.id), [[second!.id, 0]]);
  }).pipe(provideBoard),
);

it.effect("deleteColumn with cards fails and the last column cannot be deleted", () =>
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const added = yield* board.addCard(issue("1"));
    const withCard = yield* board
      .deleteColumn({ projectId, id: added.cards[0]!.columnId })
      .pipe(Effect.flip);
    assert.equal(withCard.message, "Move or remove this column's cards first.");
    const [keep, ...rest] = added.columns;
    for (const column of rest.filter((candidate) => candidate.id !== added.cards[0]!.columnId)) {
      yield* board.deleteColumn({ projectId, id: column.id });
    }
    yield* board.removeCard({ projectId, id: added.cards[0]!.id });
    const remaining = yield* board.get(projectId);
    for (const column of remaining.columns.slice(1)) {
      yield* board.deleteColumn({ projectId, id: column.id });
    }
    const last = yield* board.deleteColumn({ projectId, id: keep!.id }).pipe(Effect.flip);
    assert.equal(last._tag, "BoardError");
  }).pipe(provideBoard),
);

it.effect("reorderColumns requires exactly the board's columns", () =>
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const { columns } = yield* board.get(projectId);
    const reversed = columns.map((column) => column.id).reverse();
    const reordered = yield* board.reorderColumns({ projectId, ids: reversed });
    assert.deepEqual(
      reordered.columns.map((column) => column.id),
      reversed,
    );
    const error = yield* board
      .reorderColumns({ projectId, ids: reversed.slice(1) })
      .pipe(Effect.flip);
    assert.equal(error._tag, "BoardError");
  }).pipe(provideBoard),
);

it.effect("subscribe emits the board after each write", () =>
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const initial = yield* Deferred.make<void>();
    const written = yield* Deferred.make<number>();
    yield* board.subscribe(projectId).pipe(
      Stream.runForEach(({ cards }) =>
        cards.length === 0
          ? Deferred.succeed(initial, undefined)
          : Deferred.succeed(written, cards.length),
      ),
      Effect.forkChild,
    );
    yield* Deferred.await(initial);
    yield* board.addCard(issue("1"));
    assert.equal(yield* Deferred.await(written), 1);
  }).pipe(provideBoard),
);

it.effect("undoMove restores previous column and position", () =>
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const added = yield* board.addCard(issue("1"));
    const card = added.cards[0]!;
    const target = added.columns[3]!;
    const { moveId } = yield* board.moveCard(
      { projectId, id: card.id, columnId: target.id, position: 0, undoable: true },
      actor,
    );
    assert.isNotNull(moveId);
    const moved = (yield* board.get(projectId)).cards[0]!;
    assert.equal(moved.columnId, target.id);
    assert.equal(moved.pendingMove?.moveId, moveId);
    yield* board.undoMove({ projectId, id: card.id, moveId: moveId! });
    const restored = (yield* board.get(projectId)).cards[0]!;
    assert.equal(restored.columnId, card.columnId);
    assert.equal(restored.position, card.position);
    assert.isNull(restored.pendingMove);
  }).pipe(provideBoard),
);

it.effect("undo after two moves inside the window returns to the original column", () =>
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const added = yield* board.addCard(issue("1"));
    const card = added.cards[0]!;
    const move = (columnId: BoardColumnId) =>
      board.moveCard({ projectId, id: card.id, columnId, position: 0, undoable: true }, actor);
    yield* move(added.columns[3]!.id);
    const { moveId } = yield* move(added.columns[2]!.id);
    yield* board.undoMove({ projectId, id: card.id, moveId: moveId! });
    const restored = (yield* board.get(projectId)).cards[0]!;
    assert.equal(restored.columnId, card.columnId);
    assert.equal(restored.position, card.position);
  }).pipe(provideBoard),
);

it.effect("undoMove with stale moveId fails", () =>
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const added = yield* board.addCard(issue("1"));
    const card = added.cards[0]!;
    const { moveId } = yield* board.moveCard(
      { projectId, id: card.id, columnId: added.columns[3]!.id, position: 0, undoable: true },
      actor,
    );
    yield* board.undoMove({ projectId, id: card.id, moveId: moveId! });
    const error = yield* board
      .undoMove({ projectId, id: card.id, moveId: moveId! })
      .pipe(Effect.flip);
    assert.equal(error.message, "This move can no longer be undone.");
  }).pipe(provideBoard),
);

it.effect("a non-undoable move invalidates an earlier undoable move", () =>
  Effect.gen(function* () {
    const board = yield* BoardService.BoardService;
    const added = yield* board.addCard(issue("1"));
    const card = added.cards[0]!;
    const { moveId } = yield* board.moveCard(
      { projectId, id: card.id, columnId: added.columns[3]!.id, position: 0, undoable: true },
      actor,
    );
    yield* board.moveCard(
      { projectId, id: card.id, columnId: added.columns[4]!.id, position: 0, undoable: false },
      actor,
    );
    const error = yield* board
      .undoMove({ projectId, id: card.id, moveId: moveId! })
      .pipe(Effect.flip);
    assert.equal(error.message, "This move can no longer be undone.");
    assert.isNull((yield* board.get(projectId)).cards[0]!.pendingMove);
  }).pipe(provideBoard),
);
