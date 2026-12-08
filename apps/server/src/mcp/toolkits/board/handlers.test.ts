import {
  BoardCardId,
  BoardColumnId,
  BoardId,
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type Board,
  type BoardCard,
  type BoardCardAddInput,
  type BoardCardMoveInput,
  type IssueDetail,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import type { Tool } from "effect/ai";

import * as BoardService from "../../../board/BoardService.ts";
import * as IssueService from "../../../issue/IssueService.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as BoardHandlers from "./handlers.ts";
import { BoardToolkit } from "./tools.ts";

const PROJECT_ID = ProjectId.make("project-1");
const GITHUB = IssueTrackerKind.make("github");
const TODO = BoardColumnId.make("column:todo");
const DOING = BoardColumnId.make("column:doing");

const invocation = (): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment-1"),
  requestNamespace: "provider-session-1",
  thread: {
    threadId: ThreadId.make("thread-1"),
    providerSessionId: "provider-session-1",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["issues"]),
  issuedAt: 1,
});

const card = (id: string, columnId: BoardColumnId, position: number, key: string): BoardCard => ({
  id: BoardCardId.make(id),
  columnId,
  position,
  tracker: GITHUB,
  host: "github.com",
  scope: "acme/app",
  key,
  displayKey: `#${key}`,
  title: `Issue ${key}`,
  url: `https://github.com/acme/app/issues/${key}`,
  lastError: null,
  pendingMove: null,
  sessions: [],
});

const column = (id: BoardColumnId, position: number, name: string) => ({
  id,
  position,
  name,
  instruction: null,
  sessionMode: "new" as const,
  trackerState: null,
  modelSelection: null,
  runtimeMode: null,
  interactionMode: null,
});

const board: Board = {
  id: BoardId.make("board-1"),
  projectId: PROJECT_ID,
  columns: [column(TODO, 0, "Todo"), column(DOING, 1, "In progress")],
  cards: [card("card:1", TODO, 0, "1"), card("card:2", DOING, 0, "2")],
};

const detail = {
  tracker: GITHUB,
  host: "ghe.acme.test",
  scope: "acme/app",
  key: "7",
  displayKey: "#7",
  title: "Seven",
  url: "https://ghe.acme.test/acme/app/issues/7",
} as IssueDetail;

const makeHarness = (threads = McpToolAccessTestkit.liveThreadsLayer) =>
  Effect.gen(function* () {
    const moves = yield* Ref.make<
      ReadonlyArray<{ readonly input: BoardCardMoveInput; readonly actor: unknown }>
    >([]);
    const adds = yield* Ref.make<ReadonlyArray<BoardCardAddInput>>([]);
    const layerDependencies = Layer.mergeAll(
      Layer.mock(BoardService.BoardService)({
        get: () => Effect.succeed(board),
        addCard: (input) =>
          Ref.update(adds, (all) => [...all, input]).pipe(
            Effect.as({
              ...board,
              cards: [
                ...board.cards,
                {
                  ...card("card:7", TODO, 1, input.key),
                  host: input.host ?? "missing",
                  displayKey: input.displayKey,
                },
              ],
            }),
          ),
        moveCard: (input, actor) =>
          Ref.update(moves, (all) => [...all, { input, actor }]).pipe(Effect.as({ moveId: null })),
      }),
      Layer.mock(IssueService.IssueService)({
        linkMetadata: () => Effect.succeed(detail),
        projectScope: (projectId) =>
          Effect.succeed({
            projectId,
            tracker: GITHUB,
            host: "ghe.acme.test",
            scope: "acme/app",
          }),
        resolveUrl: (url) =>
          Effect.succeed({
            projectId: PROJECT_ID,
            tracker: GITHUB,
            host: "ghe.acme.test",
            scope: "acme/app",
            key: url.split("/").at(-1)!,
            writable: true,
          }),
      }),
      threads,
    );
    const toolkit = yield* BoardToolkit.pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(BoardHandlers.layer).pipe(
          Layer.provide(layerDependencies),
        ),
      ),
    );
    const call = <Name extends keyof typeof BoardToolkit.tools>(
      name: Name,
      params: Parameters<typeof toolkit.handle<Name>>[1],
    ) =>
      toolkit.handle(name, params).pipe(
        Stream.unwrap,
        Stream.runCollect,
        Effect.map(
          (chunk) => chunk.at(-1)!.result as Tool.Success<(typeof BoardToolkit.tools)[Name]>,
        ),
        Effect.provideService(McpInvocationContext.McpInvocationContext, invocation()),
        Effect.provide(layerDependencies),
      );
    return { moves, adds, call };
  });

describe("board toolkit handlers", () => {
  it.effect("board_move_card resolves column by name and moves without undo window", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const moved = yield* harness.call("board_move_card", {
        projectId: PROJECT_ID,
        card: "#1",
        column: "in progress",
      });
      expect(moved).toMatchObject({ id: "card:1", lastError: null });
      expect(yield* Ref.get(harness.moves)).toEqual([
        {
          input: {
            projectId: PROJECT_ID,
            id: "card:1",
            columnId: DOING,
            position: 1,
            undoable: false,
          },
          actor: {
            createdBy: "agent",
            creationSource: "mcp",
            limits: { runtimeMode: "full-access", interactionMode: "default" },
            callerThreadId: "thread-1",
          },
        },
      ]);
    }),
  );

  it.effect("board_move_card carries a restricted caller's modes to the move", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getThreadShell: (threadId) =>
            Effect.succeed(
              McpToolAccessTestkit.liveThreadShell(threadId, {
                runtimeMode: "approval-required",
                interactionMode: "plan",
              }),
            ),
        }),
      );
      yield* harness.call("board_move_card", {
        projectId: PROJECT_ID,
        card: "#1",
        column: "In progress",
      });
      expect((yield* Ref.get(harness.moves))[0]?.actor).toMatchObject({
        limits: { runtimeMode: "approval-required", interactionMode: "plan" },
      });
    }),
  );

  it.effect("board_add_card refuses an issue from another project", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const error = yield* harness
        .call("board_add_card", {
          projectId: ProjectId.make("project-2"),
          issue: "https://ghe.acme.test/acme/app/issues/7",
        })
        .pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "BoardError",
        message: expect.stringContaining("another project"),
      });
      expect(yield* Ref.get(harness.adds)).toEqual([]);
    }),
  );

  it.effect("unknown column name fails with the list of column names", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const result = yield* harness
        .call("board_move_card", { projectId: PROJECT_ID, card: "#1", column: "Nope" })
        .pipe(Effect.flip);
      expect(result).toMatchObject({
        _tag: "BoardError",
        message: expect.stringContaining("Todo, In progress"),
      });
    }),
  );

  it.effect("board_add_card passes the resolved host so the public host map is not used", () =>
    Effect.gen(function* () {
      const harness = yield* makeHarness();
      const added = yield* harness.call("board_add_card", {
        projectId: PROJECT_ID,
        issue: "https://ghe.acme.test/acme/app/issues/7",
        column: "Todo",
      });
      expect(yield* Ref.get(harness.adds)).toMatchObject([
        { projectId: PROJECT_ID, host: "ghe.acme.test", key: "7", columnId: TODO },
      ]);
      expect(added).toMatchObject({ key: "7", host: "ghe.acme.test" });
    }),
  );
});
