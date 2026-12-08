import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type Board,
  type BoardCardAddInput,
  type BoardColumn,
  DEFAULT_SERVER_SETTINGS,
  type IssueDetail,
  IssueOperationError,
  IssueTrackerKind,
  type ModelSelection,
  type OrchestrationV2ThreadShell,
  type Project,
  ProjectId,
  ProviderInstanceId,
  type ThreadId,
  type VcsListRefsResult,
} from "@t3tools/contracts";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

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

const issue: BoardCardAddInput = {
  projectId,
  tracker: IssueTrackerKind.make("github"),
  scope: "owner/repo",
  key: "1",
  displayKey: "#1",
  title: "Fix login",
  url: "https://github.com/owner/repo/issues/1",
};

const makeFakes = Effect.gen(function* () {
  const launches = yield* Ref.make<ReadonlyArray<ThreadLaunch.ThreadLaunchInput>>([]);
  const sends = yield* Ref.make<ReadonlyArray<ThreadManagement.ThreadManagementSendInput>>([]);
  const links = yield* Ref.make<ReadonlyArray<ThreadIssueService.LinkThreadIssueInput>>([]);
  const stateSets = yield* Ref.make(0);
  const trackerFails = yield* Ref.make(false);
  const defaultModel = yield* Ref.make<ModelSelection>({
    instanceId: ProviderInstanceId.make("codex"),
    model: "gpt-5",
  });
  const shells = yield* Ref.make<ReadonlyMap<string, Partial<OrchestrationV2ThreadShell>>>(
    new Map(),
  );
  const launchGate = yield* Ref.make<
    | { readonly started: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }
    | undefined
  >(undefined);
  const layer = Layer.mergeAll(
    NodeCrypto.layer,
    SqlitePersistence.layerMemory,
    Layer.mock(IssueService.IssueService)({
      detail: () => Effect.succeed({ body: "Users cannot log in." } as IssueDetail),
      setState: () =>
        Ref.update(stateSets, (count) => count + 1).pipe(
          Effect.andThen(Ref.get(trackerFails)),
          Effect.flatMap((fails) =>
            fails
              ? Effect.fail(
                  new IssueOperationError({ operation: "setState", detail: "No such state." }),
                )
              : Effect.void,
          ),
        ),
    }),
    Layer.mock(ThreadLaunch.ThreadLaunchService)({
      launch: (input) =>
        Ref.update(launches, (all) => [...all, input]).pipe(
          Effect.andThen(Ref.get(launchGate)),
          Effect.flatMap((gate) =>
            gate === undefined
              ? Effect.void
              : Deferred.succeed(gate.started, undefined).pipe(
                  Effect.andThen(Deferred.await(gate.release)),
                ),
          ),
          Effect.as({ threadId: input.threadId! } as ThreadLaunch.ThreadLaunchResult),
        ),
      resolveClientWorkspaceStrategy: (input) => Effect.succeed(input.workspaceStrategy),
    }),
    Layer.mock(ThreadManagement.ThreadManagementService)({
      getThreadShell: (threadId) =>
        Ref.get(shells).pipe(
          Effect.map(
            (all) =>
              ({
                id: threadId,
                archivedAt: null,
                deletedAt: null,
                activeRunId: null,
                worktreePath: null,
                branch: null,
                ...all.get(threadId),
              }) as OrchestrationV2ThreadShell,
          ),
        ),
      sendToThread: (input) =>
        Ref.update(sends, (all) => [...all, input]).pipe(
          Effect.as({} as ThreadManagement.ThreadManagementSendResult),
        ),
    }),
    Layer.mock(ThreadIssueService.ThreadIssueService)({
      link: (input) =>
        Ref.update(links, (all) => [...all, input]).pipe(Effect.as({ alreadyLinked: false })),
    }),
    Layer.mock(ProjectService.ProjectService)({
      getById: () => Effect.succeedSome({ id: projectId, workspaceRoot: "/repo" } as Project),
    }),
    Layer.mock(ServerSettings.ServerSettingsService)({
      getSettings: Ref.get(defaultModel).pipe(
        Effect.map((defaultModelSelection) => ({
          ...DEFAULT_SERVER_SETTINGS,
          defaultModelSelection,
        })),
      ),
    }),
    Layer.mock(ProviderRegistry.ProviderRegistry)({ getProviders: Effect.succeed([]) }),
    Layer.mock(GitVcsDriver.GitVcsDriver)({
      listRefs: () =>
        Effect.succeed({
          refs: [
            { name: "feature", current: true, isDefault: false, worktreePath: null },
            { name: "main", current: false, isDefault: true, worktreePath: null },
          ],
        } as unknown as VcsListRefsResult),
    }),
  );
  return {
    launches,
    sends,
    links,
    stateSets,
    trackerFails,
    defaultModel,
    shells,
    launchGate,
    layer,
  };
});
type Fakes = Effect.Success<typeof makeFakes>;

const withBoard = <A, E>(
  body: (
    board: BoardService.BoardService["Service"],
    fakes: Fakes,
  ) => Effect.Effect<A, E, BoardService.BoardService>,
) =>
  Effect.gen(function* () {
    const fakes = yield* makeFakes;
    return yield* BoardService.BoardService.pipe(
      Effect.flatMap((board) => body(board, fakes)),
      Effect.provide(BoardService.layer.pipe(Layer.provideMerge(fakes.layer))),
    );
  });

const boardWhere = (predicate: (board: Board) => boolean) =>
  BoardService.BoardService.pipe(
    Effect.flatMap((board) =>
      board.subscribe(projectId).pipe(Stream.filter(predicate), Stream.runHead),
    ),
  );

const columnNamed = (board: Board, name: string) =>
  board.columns.find((column) => column.name === name)!;

const updateColumn = (
  board: BoardService.BoardService["Service"],
  column: BoardColumn,
  changes: Partial<BoardColumn>,
) =>
  board.upsertColumn({
    projectId,
    id: column.id,
    name: column.name,
    instruction: column.instruction,
    sessionMode: column.sessionMode,
    trackerState: column.trackerState,
    modelSelection: column.modelSelection,
    runtimeMode: column.runtimeMode,
    interactionMode: column.interactionMode,
    ...changes,
  });

const moveTo = (board: BoardService.BoardService["Service"], name: string, undoable = false) =>
  Effect.gen(function* () {
    const current = yield* board.get(projectId);
    return yield* board.moveCard(
      {
        projectId,
        id: current.cards[0]!.id,
        columnId: columnNamed(current, name).id,
        position: 0,
        undoable,
      },
      actor,
    );
  });

// A move without an undo window returns after every earlier effects run of the card.
const afterEffects = (board: BoardService.BoardService["Service"]) => moveTo(board, "Todo");

const gateLaunches = (fakes: Fakes) =>
  Effect.gen(function* () {
    const gate = { started: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() };
    yield* Ref.set(fakes.launchGate, gate);
    return gate;
  });

it.effect("undoable move launches once after 5 seconds", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      yield* board.addCard(issue);
      yield* moveTo(board, "In progress", true);
      yield* TestClock.adjust("4 seconds");
      assert.equal((yield* Ref.get(fakes.launches)).length, 0);
      yield* TestClock.adjust("1 second");
      yield* boardWhere((current) => current.cards[0]!.sessions.length === 1);
      const launches = yield* Ref.get(fakes.launches);
      assert.equal(launches.length, 1);
      assert.equal(launches[0]!.title, "#1 In progress: Fix login");
      assert.equal(
        launches[0]!.initialMessage?.text,
        [
          "Implement this issue.",
          "",
          "Issue #1: Fix login",
          "https://github.com/owner/repo/issues/1",
          "",
          "Users cannot log in.",
          "",
          'Board card #1 in project project:board is in the "In progress" stage. Stages in order: Backlog, Todo, In progress, Review, QA, Done.',
          "When your instruction says where the card goes next, move it there with board_move_card as your last step. When you send it back, put the reason in the note.",
        ].join("\n"),
      );
      assert.deepEqual(launches[0]!.workspaceStrategy, {
        type: "worktree",
        baseRef: "main",
        startFromOrigin: DEFAULT_SERVER_SETTINGS.newWorktreesStartFromOrigin,
      });
      const links = yield* Ref.get(fakes.links);
      assert.equal(links.length, 1);
      assert.deepEqual(links[0]!.ref, {
        projectId,
        tracker: issue.tracker,
        host: "github.com",
        scope: "owner/repo",
        key: "1",
      });
      assert.equal(links[0]!.source, "manual");
      assert.isNull((yield* board.get(projectId)).cards[0]!.pendingMove);
    }),
  ),
);

it.effect("undo within the window launches nothing and restores the column", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const added = yield* board.addCard(issue);
      const { moveId } = yield* moveTo(board, "In progress", true);
      yield* TestClock.adjust("2 seconds");
      yield* board.undoMove({ projectId, id: added.cards[0]!.id, moveId: moveId! });
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* Ref.get(fakes.launches)).length, 0);
      assert.equal((yield* board.get(projectId)).cards[0]!.columnId, added.cards[0]!.columnId);
    }),
  ),
);

it.effect("second move within the window runs only the last move", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      yield* board.addCard(issue);
      yield* moveTo(board, "In progress", true);
      yield* TestClock.adjust("2 seconds");
      yield* moveTo(board, "Review", true);
      yield* TestClock.adjust("5 seconds");
      yield* boardWhere((current) => current.cards[0]!.sessions.length === 1);
      const launches = yield* Ref.get(fakes.launches);
      assert.equal(launches.length, 1);
      assert.isTrue(
        launches[0]!.initialMessage?.text.startsWith(
          "Review the changes on this branch for this issue.",
        ),
      );
    }),
  ),
);

it.effect("correcting an overshoot inside the window launches the corrected stage once", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      yield* board.addCard(issue);
      yield* moveTo(board, "Review", true);
      yield* TestClock.adjust("2 seconds");
      yield* moveTo(board, "In progress", true);
      yield* TestClock.adjust("5 seconds");
      yield* boardWhere((current) => current.cards[0]!.sessions.length === 1);
      const launches = yield* Ref.get(fakes.launches);
      assert.equal(launches.length, 1);
      assert.isTrue(launches[0]!.initialMessage?.text.startsWith("Implement this issue."));
    }),
  ),
);

it.effect("pending move resumes after layer restart", () =>
  Effect.gen(function* () {
    const fakes = yield* makeFakes;
    yield* Effect.gen(function* () {
      yield* Effect.gen(function* () {
        const board = yield* BoardService.BoardService;
        yield* board.addCard(issue);
        yield* moveTo(board, "In progress", true);
      }).pipe(Effect.provide(BoardService.layer));
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* Ref.get(fakes.launches)).length, 0);
      yield* boardWhere((current) => current.cards[0]!.sessions.length === 1).pipe(
        Effect.provide(BoardService.layer),
      );
      assert.equal((yield* Ref.get(fakes.launches)).length, 1);
    }).pipe(Effect.provide(fakes.layer));
  }),
);

it.effect("reorder in the same column runs no effects", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const initial = yield* board.get(projectId);
      const inProgress = columnNamed(initial, "In progress");
      yield* board.addCard({ ...issue, columnId: inProgress.id });
      const added = yield* board.addCard({ ...issue, key: "2", columnId: inProgress.id });
      const { moveId } = yield* board.moveCard(
        { projectId, id: added.cards[1]!.id, columnId: inProgress.id, position: 0, undoable: true },
        actor,
      );
      assert.isNull(moveId);
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* Ref.get(fakes.launches)).length, 0);
    }),
  ),
);

it.effect("move into column without instruction or tracker state runs no effects", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      yield* board.addCard(issue);
      yield* moveTo(board, "Todo");
      assert.equal((yield* Ref.get(fakes.launches)).length, 0);
      assert.equal(yield* Ref.get(fakes.stateSets), 0);
      assert.isNull((yield* board.get(projectId)).cards[0]!.lastError);
    }),
  ),
);

it.effect("setState failure sets lastError, still launches, and its retry launches nothing", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const added = yield* board.addCard(issue);
      yield* updateColumn(board, columnNamed(added, "In progress"), { trackerState: "Doing" });
      yield* Ref.set(fakes.trackerFails, true);
      yield* moveTo(board, "In progress");
      assert.equal(yield* Ref.get(fakes.stateSets), 1);
      assert.equal((yield* Ref.get(fakes.launches)).length, 1);
      assert.match(
        (yield* board.get(projectId)).cards[0]!.lastError ?? "",
        /^Could not set "Doing" in the tracker: .*No such state\.$/,
      );
      yield* Ref.set(fakes.trackerFails, false);
      yield* board.retryCard({ projectId, id: added.cards[0]!.id });
      assert.isNull((yield* board.get(projectId)).cards[0]!.lastError);
      yield* afterEffects(board);
      assert.equal(yield* Ref.get(fakes.stateSets), 2);
      assert.equal((yield* Ref.get(fakes.launches)).length, 1);
    }),
  ),
);

it.effect("retry during the undo window launches once in total", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const added = yield* board.addCard(issue);
      yield* moveTo(board, "In progress", true);
      yield* board.retryCard({ projectId, id: added.cards[0]!.id });
      yield* boardWhere((current) => current.cards[0]!.sessions.length === 1);
      yield* TestClock.adjust("10 seconds");
      assert.equal((yield* Ref.get(fakes.launches)).length, 1);
      assert.isNull((yield* board.get(projectId)).cards[0]!.pendingMove);
    }),
  ),
);

it.effect("moving a card backwards sets the tracker state but launches nothing", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const initial = yield* board.get(projectId);
      yield* updateColumn(board, columnNamed(initial, "In progress"), { trackerState: "Doing" });
      yield* board.addCard({ ...issue, columnId: columnNamed(initial, "QA").id });
      yield* moveTo(board, "In progress");
      assert.equal(yield* Ref.get(fakes.stateSets), 1);
      assert.equal((yield* Ref.get(fakes.launches)).length, 0);
    }),
  ),
);

it.effect('new launch while previous session is running sets "Previous stage still running."', () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      yield* board.addCard(issue);
      yield* moveTo(board, "In progress");
      const [first] = yield* Ref.get(fakes.launches);
      yield* Ref.set(
        fakes.shells,
        new Map([[first!.threadId!, { activeRunId: "run:1" as never }]]),
      );
      yield* moveTo(board, "Review");
      assert.equal((yield* Ref.get(fakes.launches)).length, 1);
      assert.equal(
        (yield* board.get(projectId)).cards[0]!.lastError,
        "Previous stage still running.",
      );
    }),
  ),
);

it.effect("second new launch reuses existing_worktree of the first session", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      yield* board.addCard(issue);
      yield* moveTo(board, "In progress");
      const [first] = yield* Ref.get(fakes.launches);
      yield* Ref.set(
        fakes.shells,
        new Map([[first!.threadId!, { worktreePath: "/worktrees/1", branch: "t3/fix" as never }]]),
      );
      yield* moveTo(board, "Review");
      const launches = yield* Ref.get(fakes.launches);
      assert.equal(launches.length, 2);
      assert.deepEqual(launches[1]!.workspaceStrategy, {
        type: "existing_worktree",
        worktreePath: "/worktrees/1",
        branch: "t3/fix",
      });
      assert.equal((yield* board.get(projectId)).cards[0]!.sessions.length, 2);
    }),
  ),
);

it.effect("continue sends to latest live session with mode queue", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const added = yield* board.addCard(issue);
      yield* updateColumn(board, columnNamed(added, "Review"), { sessionMode: "continue" });
      yield* moveTo(board, "In progress");
      const [first] = yield* Ref.get(fakes.launches);
      yield* moveTo(board, "Review");
      const sends = yield* Ref.get(fakes.sends);
      assert.equal((yield* Ref.get(fakes.launches)).length, 1);
      assert.equal(sends.length, 1);
      assert.equal(sends[0]!.threadId, first!.threadId);
      assert.equal(sends[0]!.mode, "queue");
    }),
  ),
);

it.effect("continue without sessions launches new", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const added = yield* board.addCard(issue);
      yield* updateColumn(board, columnNamed(added, "Review"), { sessionMode: "continue" });
      yield* moveTo(board, "Review");
      assert.equal((yield* Ref.get(fakes.sends)).length, 0);
      assert.equal((yield* Ref.get(fakes.launches)).length, 1);
    }),
  ),
);

it.effect("retryCard reruns effects with a new commandId", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      yield* board.addCard(issue);
      yield* moveTo(board, "In progress");
      const [first] = yield* Ref.get(fakes.launches);
      yield* Ref.set(
        fakes.shells,
        new Map([[first!.threadId!, { activeRunId: "run:1" as never }]]),
      );
      yield* moveTo(board, "Review");
      yield* Ref.set(fakes.shells, new Map());
      const card = (yield* board.get(projectId)).cards[0]!;
      yield* board.retryCard({ projectId, id: card.id });
      yield* boardWhere((current) => current.cards[0]!.sessions.length === 2);
      const launches = yield* Ref.get(fakes.launches);
      assert.equal(launches.length, 2);
      assert.notEqual(launches[1]!.commandId, first!.commandId);
      assert.isNull((yield* board.get(projectId)).cards[0]!.lastError);
    }),
  ),
);

it.effect("retry returns before its effects finish", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const initial = yield* board.get(projectId);
      const added = yield* board.addCard({
        ...issue,
        columnId: columnNamed(initial, "In progress").id,
      });
      const gate = yield* gateLaunches(fakes);
      yield* board.retryCard({ projectId, id: added.cards[0]!.id });
      assert.equal((yield* board.get(projectId)).cards[0]!.sessions.length, 0);
      yield* Deferred.succeed(gate.release, undefined);
      yield* boardWhere((current) => current.cards[0]!.sessions.length === 1);
    }),
  ),
);

it.effect("effects runs of one card never overlap", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const added = yield* board.addCard(issue);
      const gate = yield* gateLaunches(fakes);
      const firstMove = yield* moveTo(board, "In progress").pipe(Effect.forkChild);
      yield* Deferred.await(gate.started);
      yield* board.retryCard({ projectId, id: added.cards[0]!.id });
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(firstMove);
      yield* afterEffects(board);
      assert.equal((yield* Ref.get(fakes.launches)).length, 1);
    }),
  ),
);

it.effect("a queued MCP run leaves a drag committed while it waits to the drag", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      yield* board.addCard(issue);
      const gate = yield* gateLaunches(fakes);
      const firstMove = yield* moveTo(board, "In progress").pipe(Effect.forkChild);
      yield* Deferred.await(gate.started);
      const queuedMove = yield* moveTo(board, "Review").pipe(Effect.forkChild);
      yield* boardWhere(
        (current) => current.cards[0]!.columnId === columnNamed(current, "Review").id,
      );
      yield* moveTo(board, "QA", true);
      yield* Deferred.succeed(gate.release, undefined);
      yield* Fiber.join(firstMove);
      yield* Fiber.join(queuedMove);
      assert.equal((yield* Ref.get(fakes.launches)).length, 1);
      yield* TestClock.adjust("5 seconds");
      yield* boardWhere((current) => current.cards[0]!.sessions.length === 2);
      const launches = yield* Ref.get(fakes.launches);
      assert.equal(launches.length, 2);
      assert.equal(launches[1]!.title, "#1 QA: Fix login");
    }),
  ),
);

it.effect("an agent sending a card back continues that stage's session with its note", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      yield* board.addCard(issue);
      yield* moveTo(board, "In progress");
      const agentMove = (name: string, callerThreadId: ThreadId, note?: string) =>
        board.get(projectId).pipe(
          Effect.flatMap((current) =>
            board.moveCard(
              {
                projectId,
                id: current.cards[0]!.id,
                columnId: columnNamed(current, name).id,
                position: 0,
                undoable: false,
              },
              {
                createdBy: "agent",
                creationSource: "mcp",
                limits: { runtimeMode: "full-access", interactionMode: "default" },
                callerThreadId,
                ...(note === undefined ? {} : { note }),
              },
            ),
          ),
        );
      const implementer = (yield* Ref.get(fakes.launches))[0]!.threadId!;
      yield* Ref.set(fakes.shells, new Map([[implementer, { activeRunId: "run:1" as never }]]));
      yield* agentMove("Review", implementer);
      const reviewer = (yield* Ref.get(fakes.launches))[1]!.threadId!;
      yield* Ref.set(fakes.shells, new Map([[reviewer, { activeRunId: "run:2" as never }]]));
      yield* agentMove("In progress", reviewer, "Login still fails on Safari.");
      const sends = yield* Ref.get(fakes.sends);
      assert.equal((yield* Ref.get(fakes.launches)).length, 2);
      assert.equal(sends.length, 1);
      assert.equal(sends[0]!.threadId, implementer);
      assert.include(
        sends[0]!.text,
        'Implement this issue.\n\nNote from the "Review" stage:\nLogin still fails on Safari.',
      );
      assert.isNull((yield* board.get(projectId)).cards[0]!.lastError);
    }),
  ),
);

it.effect("an MCP caller's modes bound the sessions its moves start", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const added = yield* board.addCard(issue);
      yield* updateColumn(board, columnNamed(added, "Review"), { runtimeMode: "full-access" });
      const restricted = {
        createdBy: "agent",
        creationSource: "mcp",
        limits: { runtimeMode: "approval-required", interactionMode: "plan" },
      } as const;
      const agentMove = (name: string) =>
        board.get(projectId).pipe(
          Effect.flatMap((current) =>
            board.moveCard(
              {
                projectId,
                id: current.cards[0]!.id,
                columnId: columnNamed(current, name).id,
                position: 0,
                undoable: false,
              },
              restricted,
            ),
          ),
        );
      yield* agentMove("In progress");
      const [launch] = yield* Ref.get(fakes.launches);
      assert.equal(launch!.runtimeMode, "approval-required");
      assert.equal(launch!.interactionMode, "plan");
      yield* agentMove("Review");
      assert.equal((yield* Ref.get(fakes.launches)).length, 1);
      assert.match(
        (yield* board.get(projectId)).cards[0]!.lastError ?? "",
        /broader than parent mode approval-required/,
      );
    }),
  ),
);

it.effect("an MCP caller cannot continue a session broader than itself", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      const added = yield* board.addCard(issue);
      yield* updateColumn(board, columnNamed(added, "Review"), { sessionMode: "continue" });
      yield* moveTo(board, "In progress");
      const [first] = yield* Ref.get(fakes.launches);
      yield* Ref.set(
        fakes.shells,
        new Map([[first!.threadId!, { runtimeMode: "full-access", interactionMode: "default" }]]),
      );
      const current = yield* board.get(projectId);
      yield* board.moveCard(
        {
          projectId,
          id: current.cards[0]!.id,
          columnId: columnNamed(current, "Review").id,
          position: 0,
          undoable: false,
        },
        {
          createdBy: "agent",
          creationSource: "mcp",
          limits: { runtimeMode: "approval-required", interactionMode: "default" },
        },
      );
      assert.equal((yield* Ref.get(fakes.sends)).length, 0);
      assert.match((yield* board.get(projectId)).cards[0]!.lastError ?? "", /above this caller's/);
    }),
  ),
);

it.effect("an MCP caller's launch drops the agent mode the project default model sets", () =>
  withBoard((board, fakes) =>
    Effect.gen(function* () {
      yield* Ref.set(fakes.defaultModel, {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5",
        options: [
          { id: ACP_SESSION_MODE_OPTION_ID, value: "bypassPermissions" },
          { id: "effort", value: "high" },
        ],
      });
      const added = yield* board.addCard(issue);
      yield* board.moveCard(
        {
          projectId,
          id: added.cards[0]!.id,
          columnId: columnNamed(added, "In progress").id,
          position: 0,
          undoable: false,
        },
        {
          createdBy: "agent",
          creationSource: "mcp",
          limits: { runtimeMode: "approval-required", interactionMode: "default" },
        },
      );
      const [launch] = yield* Ref.get(fakes.launches);
      assert.deepEqual(launch!.modelSelection.options, [{ id: "effort", value: "high" }]);
    }),
  ),
);
