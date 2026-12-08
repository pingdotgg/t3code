import {
  type BoardCard,
  type BoardColumn,
  BoardError,
  type BoardMoveId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  type OrchestratorMcpFailure,
  type OrchestrationV2Actor,
  type OrchestrationV2CreationSource,
  type OrchestrationV2ThreadShell,
  type ProjectId,
  ThreadId,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { resolveNewThreadModelSelection } from "@t3tools/shared/usageLimits";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";

import * as IssueService from "../issue/IssueService.ts";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveInteractionMode,
  resolveRuntimeMode,
  withoutAgentModePicks,
} from "../mcp/delegatedTaskModes.ts";
import { assertTargetWithinLimits } from "../mcp/threadAccess.ts";
import { DispatchModeLimit, type DispatchModes } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadIssueService from "../orchestration-v2/ThreadIssueService.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { refusalOf } from "../workflows/WorkflowAgentThreads.ts";

export interface BoardMoveActor {
  readonly createdBy: OrchestrationV2Actor;
  readonly creationSource: OrchestrationV2CreationSource;
  /** An MCP caller's modes: work it starts may not run broader. */
  readonly limits?: DispatchModes;
  /** The agent session that moved the card. It is still mid-turn, so it does not block a launch. */
  readonly callerThreadId?: ThreadId;
  /** What the mover says about the move, such as a failed check's report. */
  readonly note?: string;
}

interface BoardMoveEffectsInput {
  readonly projectId: ProjectId;
  readonly card: BoardCard;
  readonly column: BoardColumn;
  readonly columnNames: ReadonlyArray<string>;
  readonly fromColumnName: string | null;
  readonly moveId: BoardMoveId;
  readonly actor: BoardMoveActor;
  readonly startsAgent: boolean;
}

const failed = (reason: string) => (cause: unknown) =>
  new BoardError({
    message: `${reason}: ${refusalOf(cause) ?? (cause instanceof Error ? cause.message : String(cause))}`,
    cause,
  });

// As t3_thread_launch: a mode the column sets may not exceed the caller's, a default is lowered to it.
const callerBound = <Mode>(
  resolve: (limit: Mode, requested: Mode) => Effect.Effect<Mode, OrchestratorMcpFailure>,
  limit: Mode | undefined,
  columnMode: Mode | null,
  fallback: Mode,
) =>
  limit === undefined
    ? Effect.succeed(columnMode ?? fallback)
    : columnMode === null
      ? resolve(limit, fallback).pipe(Effect.orElseSucceed(() => limit))
      : resolve(limit, columnMode);

const stageContext = (input: BoardMoveEffectsInput) => {
  const note = input.actor.note?.trim() ?? "";
  return [
    ...(note === ""
      ? []
      : [
          "",
          input.fromColumnName === null
            ? "Note on this move:"
            : `Note from the "${input.fromColumnName}" stage:`,
          note,
        ]),
    "",
    `Board card ${input.card.displayKey} in project ${input.projectId} is in the "${input.column.name}" stage. Stages in order: ${input.columnNames.join(", ")}.`,
    "When your instruction says where the card goes next, move it there with board_move_card as your last step. When you send it back, put the reason in the note.",
  ];
};

const errorMessageOf = <R>(effect: Effect.Effect<void, BoardError, R>) =>
  effect.pipe(Effect.match({ onFailure: (error) => error.message, onSuccess: () => null }));

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const issues = yield* IssueService.IssueService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const threadIssues = yield* ThreadIssueService.ThreadIssueService;
  const projects = yield* ProjectService.ProjectService;
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const settings = yield* ServerSettings.ServerSettingsService;
  const git = yield* GitVcsDriver.GitVcsDriver;

  // Derived from the card and move, so a launch or send asked for twice is accepted once.
  const idOf = (card: BoardCard, moveId: BoardMoveId, step: "launch" | "send") =>
    digest
      .digestHex(Digest.sha256, new TextEncoder().encode(`${card.id}:${moveId}:${step}`))
      .pipe(Effect.map((hash) => `board:${hash}`));

  const refOf = (projectId: ProjectId, card: BoardCard) => ({
    projectId,
    tracker: card.tracker,
    host: card.host,
    scope: card.scope,
    key: card.key,
  });

  // The new-thread composer's default: the repository's default branch, else the checked-out one.
  const defaultBaseRef = (workspaceRoot: string) =>
    git.listRefs({ cwd: workspaceRoot }).pipe(
      Effect.map(
        ({ refs }) =>
          (refs.find((ref) => ref.isDefault) ?? refs.find((ref) => ref.current))?.name ?? "HEAD",
      ),
      Effect.orElseSucceed(() => "HEAD"),
    );

  const setTrackerState = Effect.fn("boardMoveEffects.setTrackerState")(function* (
    input: BoardMoveEffectsInput,
    state: string,
  ) {
    yield* issues
      .setState({ ...refOf(input.projectId, input.card), state })
      .pipe(Effect.mapError(failed(`Could not set "${state}" in the tracker`)));
  });

  const launchStage = Effect.fn("boardMoveEffects.launchStage")(function* (
    input: BoardMoveEffectsInput,
    instruction: string,
    shells: ReadonlyArray<OrchestrationV2ThreadShell | null>,
  ) {
    const { projectId, card, column } = input;
    const previous = shells.at(-1);
    if ((previous?.activeRunId ?? null) !== null && previous?.id !== input.actor.callerThreadId) {
      return yield* new BoardError({ message: "Previous stage still running." });
    }
    const project = yield* projects
      .getById(projectId)
      .pipe(Effect.mapError(failed("Could not read the project")));
    if (Option.isNone(project)) {
      return yield* new BoardError({ message: "This board's project no longer exists." });
    }
    const defaults = resolveProjectSettings(
      yield* settings.getSettings.pipe(Effect.mapError(failed("Could not read settings"))),
      projectId,
      project.value,
    ).settings;
    const providerList = yield* providers.getProviders;
    const modelSelection =
      column.modelSelection ??
      resolveNewThreadModelSelection({
        defaultSelection: defaults.defaultModelSelection,
        fallbackSelection: defaults.fallbackModelSelection,
        providers: providerList,
        settings: defaults,
        projectId,
        now: DateTime.toEpochMillis(yield* DateTime.now),
      }).selection;
    if (modelSelection === null) {
      return yield* new BoardError({
        message: "No default model for this project. Set a model on the column.",
      });
    }
    const limits = input.actor.limits;
    const refused = failed("Could not start the session");
    const descriptors = providerOptionDescriptors(
      providerList.find((provider) => provider.instanceId === modelSelection.instanceId),
    );
    if (limits !== undefined && column.modelSelection !== null) {
      yield* refuseAgentModePick({
        callerRuntimeMode: limits.runtimeMode,
        picked: column.modelSelection.options,
        descriptors,
        held: undefined,
      }).pipe(Effect.mapError(refused));
    }
    // The project default is not the caller's pick, so its agent mode is dropped rather than refused.
    const defaultOptions = withoutAgentModePicks(modelSelection.options, descriptors);
    const launchSelection =
      limits === undefined ||
      limits.runtimeMode === "full-access" ||
      column.modelSelection !== null ||
      defaultOptions === undefined
        ? modelSelection
        : { ...modelSelection, options: defaultOptions };
    const runtimeMode = yield* callerBound(
      resolveRuntimeMode,
      limits?.runtimeMode,
      column.runtimeMode,
      defaults.defaultRuntimeMode,
    ).pipe(Effect.mapError(refused));
    const interactionMode = yield* callerBound(
      resolveInteractionMode,
      limits?.interactionMode,
      column.interactionMode,
      DEFAULT_PROVIDER_INTERACTION_MODE,
    ).pipe(Effect.mapError(refused));
    const worktree = shells[0];
    const workspaceStrategy: ThreadLaunch.ThreadLaunchWorkspaceStrategy =
      worktree?.worktreePath != null
        ? {
            type: "existing_worktree",
            worktreePath: worktree.worktreePath,
            ...(worktree.branch === null ? {} : { branch: worktree.branch }),
          }
        : yield* launches.resolveClientWorkspaceStrategy({
            projectId,
            workspaceStrategy: {
              type: "worktree",
              baseRef: yield* defaultBaseRef(project.value.workspaceRoot),
              startFromOrigin: defaults.newWorktreesStartFromOrigin,
            },
          });
    const body = yield* issues.detail(refOf(projectId, card)).pipe(
      Effect.map((detail) => detail.body.trim()),
      Effect.orElseSucceed(() => ""),
    );
    const id = yield* idOf(card, input.moveId, "launch");
    const launched = yield* launches
      .launch({
        commandId: CommandId.make(id),
        threadId: ThreadId.make(id),
        projectId,
        title: `${card.displayKey} ${column.name}: ${card.title}`,
        titleRenamed: true,
        modelSelection: launchSelection,
        runtimeMode,
        interactionMode,
        workspaceStrategy,
        initialMessage: {
          messageId: MessageId.make(id),
          text: [
            instruction,
            "",
            `Issue ${card.displayKey}: ${card.title}`,
            card.url,
            ...(body === "" ? [] : ["", body]),
            ...stageContext(input),
          ].join("\n"),
          attachments: [],
        },
        createdBy: input.actor.createdBy,
        creationSource: input.actor.creationSource,
      })
      .pipe(Effect.mapError(refused));
    // Recorded before linking: the running-stage and worktree checks read it on the next move.
    yield* sql`
      INSERT INTO board_card_sessions (card_id, thread_id, column_id, launched_at)
      VALUES (${card.id}, ${launched.threadId}, ${column.id}, ${DateTime.formatIso(yield* DateTime.now)})
      ON CONFLICT DO NOTHING
    `.pipe(Effect.mapError(failed("Could not record the session")));
    yield* threadIssues
      .link({
        threadId: launched.threadId,
        ref: refOf(projectId, card),
        url: card.url,
        displayKey: card.displayKey,
        title: card.title,
        source: "manual",
      })
      .pipe(Effect.mapError(failed("Could not link the session to the issue")));
  });

  const runStage = Effect.fn("boardMoveEffects.runStage")(function* (
    input: BoardMoveEffectsInput,
    instruction: string,
  ) {
    const shells = yield* Effect.forEach(input.card.sessions, (session) =>
      threads.getThreadShell(session.threadId),
    ).pipe(Effect.mapError(failed("Could not read the card's sessions")));
    const live = input.card.sessions.flatMap((session, index) => {
      const shell = shells[index];
      return shell != null && shell.archivedAt === null && shell.deletedAt === null
        ? [{ columnId: session.columnId, shell }]
        : [];
    });
    // A card back in a stage it ran before picks up that stage's session, as after a failed check.
    const target =
      live.findLast((session) => session.columnId === input.column.id)?.shell ??
      (input.column.sessionMode === "continue" ? live.at(-1)?.shell : undefined);
    if (target !== undefined) {
      const refused = failed("Could not send to the session");
      if (input.actor.limits !== undefined) {
        yield* assertTargetWithinLimits(input.actor.limits, target).pipe(Effect.mapError(refused));
      }
      const id = yield* idOf(input.card, input.moveId, "send");
      yield* threads
        .sendToThread({
          projectId: input.projectId,
          commandId: CommandId.make(id),
          threadId: target.id,
          messageId: MessageId.make(id),
          text: [instruction, ...stageContext(input)].join("\n"),
          attachments: [],
          mode: "queue",
          createdBy: input.actor.createdBy,
          creationSource: input.actor.creationSource,
        })
        .pipe(Effect.mapError(refused));
      return;
    }
    yield* launchStage(input, instruction, shells);
  });

  const runMoveEffects = Effect.fn("boardMoveEffects.run")(function* (
    input: BoardMoveEffectsInput,
  ) {
    const trackerState = input.column.trackerState;
    const instruction = input.column.instruction?.trim() ?? "";
    const errors = [
      trackerState === null ? null : yield* errorMessageOf(setTrackerState(input, trackerState)),
      instruction === "" || !input.startsAgent
        ? null
        : yield* errorMessageOf(
            runStage(input, instruction).pipe(
              // The orchestrator refuses a send into a session broader than the caller.
              Effect.provideService(DispatchModeLimit, input.actor.limits),
            ),
          ),
    ].filter((message) => message !== null);
    yield* sql`
      UPDATE board_cards SET last_error = ${errors.length === 0 ? null : errors.join("\n")}
      WHERE card_id = ${input.card.id}
    `.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not record a board card's move result", {
          cardId: input.card.id,
          cause,
        }),
      ),
    );
  });

  return runMoveEffects;
});
