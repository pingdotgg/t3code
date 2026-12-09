/**
 * The context-agent app's HTTP API for one conversation's board: its subagents, its Goal, whether
 * the Goal runs as a kanban board, the Plan's cards, and what waits for a person (the cards'
 * decisions and the agents' tool calls), with the commands that answer them. Decoding is lenient,
 * so an app older or newer than this client reads as much as it can instead of failing the board.
 */
import {
  ContextAgentBoardAgentRole,
  type ContextAgentBoardAgentStatus,
  type ContextAgentBoardLoop,
  type ContextAgentBoardOutcome,
  type ContextAgentCardAgentMessageDelivery,
  type ContextAgentCardApproval,
  type ContextAgentCardDetails,
  type ContextAgentCardFailure,
  ContextAgentCardStatus,
  type ContextAgentCardStop,
  type ContextAgentCardStopReason,
  type ContextAgentCommand,
  ContextAgentCommandError,
  type ContextAgentDecision,
  type ContextAgentDecisionChoice,
  ContextAgentDecisionQuestion,
  type ContextAgentGoalMerge,
  type ContextAgentGoalMergeState,
  ContextAgentGoalStatus,
  type ContextAgentOutcomeState,
  ContextAgentReadError,
  type ContextAgentTranscriptMessage,
  type ContextAgentToolApproval,
  type ContextAgentTranscriptTool,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Match from "effect/Match";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { normalizeAppUrl, REQUEST_TIMEOUT } from "../status.ts";

/** What one read of the app answered. */
export type EngineRead<A> =
  | { readonly _tag: "read"; readonly value: A }
  /** The app does not know the conversation. */
  | { readonly _tag: "unknownSession" }
  /** The app did not answer, or answered something unusable. */
  | { readonly _tag: "unread" };

const unread = { _tag: "unread" } as const;

/** A subagent the board started, as the app reports it (`SubagentView.board`). */
export interface EngineBoardAgent {
  readonly id: string;
  readonly name: string;
  readonly goalInstanceId: string;
  readonly cardId: string | null;
  /**
   * The card's title as the app names it; null when the card is not in the current Goal's Plan,
   * undefined when the answer does not say (a transcript's agent).
   */
  readonly cardTitle?: string | null;
  readonly role: ContextAgentBoardAgentRole;
  readonly status: ContextAgentBoardAgentStatus;
  readonly createdAt: number;
  readonly updatedAt: number;
}

const EngineAgentStatus = Schema.Literals([
  "running",
  "completed",
  "failed",
  "cancelled",
  "interrupted",
]);

const AGENT_STATUSES = {
  running: "running",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  interrupted: "cancelled",
} satisfies Record<typeof EngineAgentStatus.Type, ContextAgentBoardAgentStatus>;

const EngineSubagent = Schema.Struct({
  id: Schema.String,
  name: Schema.NullOr(Schema.String),
  status: Schema.String,
  createdAt: Schema.Finite,
  updatedAt: Schema.Finite,
  // Apps older than the board marker leave it out: none of their agents reads as the board's.
  board: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        goalInstanceId: Schema.String,
        cardId: Schema.NullOr(Schema.String),
        role: Schema.String,
        // The status list names the card when it belongs to the conversation's current Goal.
        cardTitle: Schema.optional(Schema.NullOr(Schema.String)),
      }),
    ),
  ),
});
const decodeSubagentList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
const decodeSubagent = Schema.decodeUnknownOption(EngineSubagent);
const isBoardAgentRole = Schema.is(ContextAgentBoardAgentRole);
const isEngineAgentStatus = Schema.is(EngineAgentStatus);

/** A role or status this client does not know leaves the agent out, not the whole list. */
const boardAgent = (item: unknown): Option.Option<EngineBoardAgent> =>
  Option.flatMap(decodeSubagent(item), (agent) => {
    const board = agent.board;
    if (
      board == null ||
      agent.name === null ||
      !isBoardAgentRole(board.role) ||
      !isEngineAgentStatus(agent.status)
    ) {
      return Option.none();
    }
    return Option.some({
      id: agent.id,
      name: agent.name,
      goalInstanceId: board.goalInstanceId,
      cardId: board.cardId,
      ...(board.cardTitle === undefined ? {} : { cardTitle: board.cardTitle }),
      role: board.role,
      status: AGENT_STATUSES[agent.status],
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
    });
  });

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

/** The conversation's own URL, or `path` under it. */
export const sessionUrl = (appUrl: string, sessionId: string, path: string) =>
  `${normalizeAppUrl(appUrl)}/api/sessions/${encodeURIComponent(sessionId)}${path === "" ? "" : `/${path}`}`;

/**
 * One read of the conversation's `path`. A 404 with one of `gone` reads as the conversation the app
 * does not know: the transcript of an agent it does not have answers `subagent_not_found`.
 */
const readSession = <A>(
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  path: string,
  decode: (body: string) => Option.Option<A>,
  gone: ReadonlyArray<string> = ["session_not_found"],
): Effect.Effect<EngineRead<A>> =>
  Effect.scoped(
    httpClient.execute(HttpClientRequest.get(sessionUrl(appUrl, sessionId, path))).pipe(
      Effect.flatMap((response) =>
        Effect.map(response.text, (body): EngineRead<A> => {
          if (response.status === 404) {
            return Option.exists(decodeRefusal(body), ({ error }) => gone.includes(error))
              ? { _tag: "unknownSession" }
              : unread;
          }
          if (response.status !== 200) return unread;
          return Option.match(decode(body), {
            onNone: () => unread,
            onSome: (value) => ({ _tag: "read", value }),
          });
        }),
      ),
    ),
  ).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.catchCause(() => Effect.succeed(unread)),
  );

/**
 * The conversation's agents that its board started, oldest first, from the app's status list:
 * each agent's state and card without its task or answer, which the board does not show.
 */
export const readBoardAgents = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<ReadonlyArray<EngineBoardAgent>>> =>
  readSession(httpClient, appUrl, sessionId, "subagents/status", (body) =>
    Option.map(decodeSubagentList(body), (items) =>
      items.flatMap((item) => Option.toArray(boardAgent(item))),
    ),
  );

/** Cuts a text the panel shows to `limit` characters. */
const cutTo = (limit: number) => (text: string) =>
  text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
const cutTitle = cutTo(200);
const cutStatement = cutTo(1_500);
const cutOutcome = cutTo(500);
const cutNote = cutTo(800);
const cutDescription = cutTo(8_000);
const cutCriterion = cutTo(1_000);

/**
 * `GET /api/sessions/:session/board`: the Plan as cards and the Goal's outcomes. Each card and
 * outcome decodes on its own, so one this client cannot read leaves out only itself.
 */
const decodeBoardView = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      plan: Schema.optional(Schema.NullOr(Schema.Unknown)),
      cards: Schema.Array(Schema.Struct({ card: Schema.Unknown })),
      outcomes: Schema.optional(Schema.Array(Schema.Unknown)),
    }),
  ),
);

const EnginePlanCard = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  description: Schema.optional(Schema.String),
  status: Schema.String,
  dependsOn: Schema.optional(Schema.Array(Schema.String)),
  acceptanceCriteria: Schema.optional(Schema.Array(Schema.String)),
  outcomes: Schema.optional(Schema.Array(Schema.String)),
  // Only whether it is set matters: who put the card on hold is not shown.
  hold: Schema.optional(Schema.Unknown),
  approval: Schema.optional(
    Schema.Struct({
      review: Schema.optional(
        Schema.Struct({ decision: Schema.Literals(["ask", "block"]), reason: Schema.String }),
      ),
    }),
  ),
});
type EnginePlanCard = typeof EnginePlanCard.Type;
const decodePlanCard = Schema.decodeUnknownOption(EnginePlanCard);
const isCardStatus = Schema.is(ContextAgentCardStatus);

const EngineOutcomeTag = Schema.Literals([
  "Unplanned",
  "InProgress",
  "AwaitingCheck",
  "Met",
  "NotMet",
]);
const OUTCOME_STATES = {
  Unplanned: "unplanned",
  InProgress: "in_progress",
  AwaitingCheck: "awaiting_check",
  Met: "met",
  NotMet: "not_met",
} satisfies Record<typeof EngineOutcomeTag.Type, ContextAgentOutcomeState>;
const decodeOutcome = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    text: Schema.String,
    status: Schema.Struct({ _tag: EngineOutcomeTag, summary: Schema.optional(Schema.String) }),
  }),
);

/** A card of the Plan as the board shows it, before the kanban loop's view of it joins. */
export interface EngineBoardCard {
  readonly id: string;
  /** Its place in the Plan from 1, counting the cards this client could not read too. */
  readonly number: number;
  readonly title: string;
  readonly status: ContextAgentCardStatus;
  readonly held: boolean;
  readonly approval: ContextAgentCardApproval | null;
  readonly outcomes: ReadonlyArray<string>;
  readonly dependsOn: ReadonlyArray<string>;
}

/** The conversation's Plan as a board. */
export interface EngineBoard {
  readonly hasPlan: boolean;
  readonly cards: ReadonlyArray<EngineBoardCard>;
  readonly outcomes: ReadonlyArray<ContextAgentBoardOutcome>;
}

const boardCard = (card: EnginePlanCard, index: number): Option.Option<EngineBoardCard> => {
  const status = card.status;
  if (!isCardStatus(status)) return Option.none();
  return Option.some({
    id: card.id,
    number: index + 1,
    title: cutTitle(card.title),
    status,
    held: card.hold !== undefined,
    approval:
      card.approval === undefined
        ? null
        : {
            review:
              card.approval.review === undefined
                ? null
                : { ...card.approval.review, reason: cutNote(card.approval.review.reason) },
          },
    outcomes: card.outcomes ?? [],
    dependsOn: card.dependsOn ?? [],
  });
};

/** The Plan's cards, in its order, and the Goal's outcomes with where each stands. */
export const readBoard = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<EngineBoard>> =>
  readSession(httpClient, appUrl, sessionId, "board", (body) =>
    Option.map(decodeBoardView(body), (view) => ({
      hasPlan: view.plan != null,
      cards: view.cards.flatMap(({ card }, index) =>
        Option.toArray(
          Option.flatMap(decodePlanCard(card), (decoded) => boardCard(decoded, index)),
        ),
      ),
      outcomes: (view.outcomes ?? []).flatMap((item) =>
        Option.toArray(
          Option.map(decodeOutcome(item), (outcome): ContextAgentBoardOutcome => ({
            id: outcome.id,
            text: cutOutcome(outcome.text),
            state: OUTCOME_STATES[outcome.status._tag],
            summary:
              outcome.status.summary === undefined ? null : cutOutcome(outcome.status.summary),
          })),
        ),
      ),
    })),
  );

/** The titles of the cards on the conversation's Plan, by card id. */
export const readCardTitles = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<ReadonlyMap<string, string>>> =>
  Effect.map(readBoard(httpClient, appUrl, sessionId), (read) =>
    read._tag === "read"
      ? { _tag: "read", value: new Map(read.value.cards.map((card) => [card.id, card.title])) }
      : read,
  );

/** Why a checker did not pass work: only a rejection carries its words, and a change its files. */
const EngineVerdict = Schema.Struct({
  _tag: Schema.String,
  note: Schema.optional(Schema.String),
  files: Schema.optional(Schema.Array(Schema.String)),
});
type EngineVerdict = typeof EngineVerdict.Type;

const EngineFailureTag = Schema.Literals([
  "Agent",
  "CutOff",
  "Worktree",
  "Verification",
  "GoalBranchKeptMoving",
  "Defect",
]);
const FAILURES = {
  Agent: "agent",
  CutOff: "cut_off",
  Worktree: "worktree",
  Verification: "verification",
  GoalBranchKeptMoving: "goal_branch_kept_moving",
  Defect: "defect",
} satisfies Record<typeof EngineFailureTag.Type, ContextAgentCardFailure>;
const EngineFailure = Schema.Struct({
  _tag: EngineFailureTag,
  verdict: Schema.optional(EngineVerdict),
});

const EngineHoldTag = Schema.Literals([
  "RetryBackoff",
  "ReplanRequested",
  "RepeatedFailure",
  "MergeConflict",
  "DeadLettered",
  "GoalChanged",
  "UpstreamRegressed",
]);
const STOP_REASONS = {
  RetryBackoff: "retry_backoff",
  ReplanRequested: "replan_requested",
  RepeatedFailure: "repeated_failure",
  MergeConflict: "merge_conflict",
  DeadLettered: "unreadable",
  GoalChanged: "goal_changed",
  UpstreamRegressed: "upstream_regressed",
} satisfies Record<typeof EngineHoldTag.Type, ContextAgentCardStopReason>;
/** `KanbanCardView.reason`: the hold's tag, and what it carries. */
const decodeHoldReason = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: EngineHoldTag,
    failure: Schema.optional(Schema.NullOr(Schema.Unknown)),
    verdict: Schema.optional(EngineVerdict),
    files: Schema.optional(Schema.Array(Schema.String)),
    note: Schema.optional(Schema.String),
  }),
);
const decodeFailure = Schema.decodeUnknownOption(EngineFailure);

const fileList = (files: ReadonlyArray<string>) => cutNote(files.join(", "));

/** What a checker's verdict says to a person: its words, or the files it changed. */
const verdictNote = (verdict: EngineVerdict | undefined): string | null =>
  verdict?.note !== undefined
    ? cutNote(verdict.note)
    : verdict?.files !== undefined && verdict.files.length > 0
      ? fileList(verdict.files)
      : null;

/** Why the loop stopped or delayed a card; none for a reason this client does not know. */
const cardStop = (reason: unknown): ContextAgentCardStop | null =>
  Option.getOrNull(
    Option.map(decodeHoldReason(reason), (hold) => {
      // A failure of a kind this client does not know still says the card stopped.
      const failure = Option.getOrUndefined(
        Option.flatMap(Option.fromNullishOr(hold.failure), decodeFailure),
      );
      return {
        reason: STOP_REASONS[hold._tag],
        failure: failure === undefined ? null : FAILURES[failure._tag],
        note:
          hold.note !== undefined
            ? cutNote(hold.note)
            : hold.files !== undefined
              ? fileList(hold.files)
              : verdictNote(hold.verdict ?? failure?.verdict),
      };
    }),
  );

const EngineMergeTag = Schema.Literals([
  "ResolvingConflict",
  "Verifying",
  "VerifyFailed",
  "WaitingWorktree",
  "TargetMoving",
  "AwaitingDecision",
  "Merged",
  "ManualMerge",
  "PullRequestPending",
  "PullRequestCreated",
  "PullRequestUncertain",
  "PullRequestFailed",
  "Stopped",
]);
const MERGE_STATES = {
  ResolvingConflict: "resolving_conflict",
  Verifying: "verifying",
  VerifyFailed: "verify_failed",
  WaitingWorktree: "waiting_worktree",
  TargetMoving: "target_moving",
  AwaitingDecision: "awaiting_decision",
  Merged: "merged",
  ManualMerge: "manual_merge",
  PullRequestPending: "pull_request_pending",
  PullRequestCreated: "pull_request_created",
  PullRequestUncertain: "pull_request_uncertain",
  PullRequestFailed: "pull_request_failed",
  Stopped: "stopped",
} satisfies Record<typeof EngineMergeTag.Type, ContextAgentGoalMergeState>;
const decodeMerge = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: EngineMergeTag,
    url: Schema.optional(Schema.String),
    files: Schema.optional(Schema.Array(Schema.String)),
    verdict: Schema.optional(EngineVerdict),
  }),
);

const goalMerge = (merge: unknown): ContextAgentGoalMerge | null =>
  Option.getOrNull(
    Option.map(decodeMerge(merge), (state) => ({
      state: MERGE_STATES[state._tag],
      url: state.url ?? null,
      note: state.files !== undefined ? fileList(state.files) : verdictNote(state.verdict),
    })),
  );

const EngineLoopTag = Schema.Literals(["Healthy", "Retrying", "Exhausted", "Defected"]);
const isEngineLoopTag = Schema.is(EngineLoopTag);
/** A loop that ran out of retries or hit a bug stops alike: it waits for a person to restart it. */
const LOOPS = {
  Healthy: "healthy",
  Retrying: "retrying",
  Exhausted: "stopped",
  Defected: "stopped",
} satisfies Record<typeof EngineLoopTag.Type, ContextAgentBoardLoop>;

/**
 * `GET /api/sessions/:session/kanban`. Every field past `active` is optional, so a board that
 * does not run, or an older app, still reads.
 */
const decodeKanbanView = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      active: Schema.Boolean,
      goalInstanceId: Schema.optional(Schema.String),
      cards: Schema.optional(Schema.Array(Schema.Unknown)),
      loop: Schema.optional(Schema.Struct({ _tag: Schema.String })),
      plannerStalled: Schema.optional(Schema.Boolean),
      goalPaused: Schema.optional(Schema.Boolean),
      schedule: Schema.optional(
        Schema.NullOr(
          Schema.Struct({
            targetBranch: Schema.optional(Schema.NullOr(Schema.String)),
            merge: Schema.optional(Schema.Unknown),
          }),
        ),
      ),
    }),
  ),
);
const decodeKanbanCard = Schema.decodeUnknownOption(
  Schema.Struct({
    cardId: Schema.String,
    reason: Schema.optional(Schema.Unknown),
    failures: Schema.optional(Schema.Finite),
  }),
);

/** What the kanban loop knows about a card beyond the Plan. */
export interface EngineKanbanCard {
  readonly failures: number;
  readonly stop: ContextAgentCardStop | null;
}

/** The Goal running as a kanban board, as its loop sees it. */
export interface EngineKanban {
  /** The Goal running as a board; null when none runs. */
  readonly goalInstanceId: string | null;
  readonly loop: ContextAgentBoardLoop;
  readonly plannerStalled: boolean;
  readonly paused: boolean;
  readonly targetBranch: string | null;
  readonly merge: ContextAgentGoalMerge | null;
  readonly cards: ReadonlyMap<string, EngineKanbanCard>;
}

/** Whether the conversation's Goal runs as a kanban board, and what its loop knows. */
export const readKanban = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<EngineKanban>> =>
  readSession(httpClient, appUrl, sessionId, "kanban", (body) =>
    Option.map(decodeKanbanView(body), (kanban) => {
      const loop = kanban.loop?._tag;
      return {
        goalInstanceId: kanban.active ? (kanban.goalInstanceId ?? null) : null,
        loop: loop !== undefined && isEngineLoopTag(loop) ? LOOPS[loop] : "healthy",
        plannerStalled: kanban.plannerStalled ?? false,
        paused: kanban.goalPaused ?? false,
        targetBranch: kanban.schedule?.targetBranch ?? null,
        merge: goalMerge(kanban.schedule?.merge ?? null),
        cards: new Map(
          (kanban.cards ?? []).flatMap((item) =>
            Option.toArray(
              Option.map(
                decodeKanbanCard(item),
                (card) =>
                  [
                    card.cardId,
                    {
                      failures: Math.max(0, Math.trunc(card.failures ?? 0)),
                      stop: cardStop(card.reason ?? null),
                    },
                  ] as const,
              ),
            ),
          ),
        ),
      };
    }),
  );

/** The conversation's Goal: what it is after, and how it stands. */
export interface EngineGoal {
  readonly statement: string;
  readonly status: ContextAgentGoalStatus;
}

/** `GET /api/sessions/:session`: only its workflow's phase and Goal are read. */
const decodeSessionGoal = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      workflow: Schema.Struct({
        phase: Schema.String,
        goal: Schema.NullOr(Schema.Struct({ statement: Schema.String, status: Schema.String })),
      }),
    }),
  ),
);
const isGoalStatus = Schema.is(ContextAgentGoalStatus);

/**
 * The conversation's Goal; null in Chat mode, before a Goal is written, or for a status this
 * client does not know.
 */
export const readGoal = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<EngineGoal | null>> =>
  readSession(httpClient, appUrl, sessionId, "", (body) =>
    Option.map(decodeSessionGoal(body), ({ workflow }) => {
      const goal = workflow.phase === "chat" ? null : workflow.goal;
      const statement = goal?.statement.trim() ?? "";
      return goal === null || statement === "" || !isGoalStatus(goal.status)
        ? null
        : { statement: cutStatement(statement), status: goal.status };
    }),
  );

/** `GET …/kanban/cards/:card/folder`: null when the card has no folder now. */
const decodeCardFolder = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.NullOr(Schema.Struct({ folder: Schema.String, branch: Schema.NullOr(Schema.String) })),
  ),
);

/**
 * One card's task and folder, read when a person opens it. Null when the app does not know the
 * conversation or the board has no such card; a failure when the app does not answer.
 */
export const readCardDetails = Effect.fn("ContextAgentEngineBoard.readCardDetails")(function* (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  cardId: string,
): Effect.fn.Return<ContextAgentCardDetails | null, ContextAgentReadError> {
  const [board, folder] = yield* Effect.all(
    [
      readSession(httpClient, appUrl, sessionId, "board", (body) =>
        Option.map(decodeBoardView(body), (view) =>
          Option.getOrNull(
            Arr.findFirst(view.cards, ({ card }) =>
              Option.filter(decodePlanCard(card), (decoded) => decoded.id === cardId),
            ),
          ),
        ),
      ),
      readSession(
        httpClient,
        appUrl,
        sessionId,
        `kanban/cards/${encodeURIComponent(cardId)}/folder`,
        decodeCardFolder,
      ),
    ],
    { concurrency: "unbounded" },
  );
  if (board._tag === "unknownSession" || folder._tag === "unknownSession") return null;
  if (board._tag === "unread" || folder._tag === "unread") {
    return yield* new ContextAgentReadError({ message: "The context-agent app did not answer." });
  }
  const card = board.value;
  if (card === null) return null;
  return {
    cardId,
    description: cutDescription(card.description ?? ""),
    acceptanceCriteria: (card.acceptanceCriteria ?? []).map(cutCriterion),
    folder:
      folder.value === null ? null : { path: folder.value.folder, branch: folder.value.branch },
  };
});

/** The longest message text a transcript keeps; a card's task with its Goal fits well within. */
const MESSAGE_TEXT_LIMIT = 16_000;

const TextPart = Schema.Struct({ type: Schema.Literal("text"), content: Schema.String });
const ToolCallPart = Schema.Struct({
  type: Schema.Literal("tool-call"),
  id: Schema.String,
  name: Schema.String,
  state: Schema.String,
});
const ToolResultPart = Schema.Struct({
  type: Schema.Literal("tool-result"),
  toolCallId: Schema.String,
  state: Schema.String,
});
const decodeTextPart = Schema.decodeUnknownOption(TextPart);
const decodeToolCallPart = Schema.decodeUnknownOption(ToolCallPart);
const decodeToolResultPart = Schema.decodeUnknownOption(ToolResultPart);

/** `GET /api/sessions/:session/subagents/:subagent`: the agent and a page of its conversation. */
const decodeTranscript = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      subagent: Schema.Unknown,
      messages: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          role: Schema.String,
          parts: Schema.Array(Schema.Unknown),
        }),
      ),
      older: Schema.NullOr(Schema.String),
      /** The run still going, which `followAgentRun` follows; an older app leaves it out. */
      activeRun: Schema.optional(Schema.NullOr(Schema.Struct({ runId: Schema.String }))),
    }),
  ),
);

/** The text a transcript message keeps of a longer one. */
export const cutShort = (text: string) =>
  text.length <= MESSAGE_TEXT_LIMIT ? text : `${text.slice(0, MESSAGE_TEXT_LIMIT)}\n\n…`;

/**
 * A message as the panel shows it: its text, and the tools it called with how each ended. The
 * orchestrator's notes to the agent and thinking are left out, and so are tool arguments and
 * results, which are what make a transcript large.
 */
const transcriptMessage = (message: {
  readonly id: string;
  readonly role: string;
  readonly parts: ReadonlyArray<unknown>;
}): Option.Option<ContextAgentTranscriptMessage> => {
  if (message.role !== "user" && message.role !== "assistant") return Option.none();
  const texts = message.parts.flatMap((part) =>
    Option.toArray(Option.map(decodeTextPart(part), ({ content }) => content)),
  );
  const results = new Map(
    message.parts.flatMap((part) =>
      Option.toArray(
        Option.map(decodeToolResultPart(part), (result) => [result.toolCallId, result] as const),
      ),
    ),
  );
  const tools = message.parts.flatMap((part) =>
    Option.toArray(
      Option.map(decodeToolCallPart(part), (call): ContextAgentTranscriptTool => {
        const result = results.get(call.id);
        const failed = call.state === "error" || result?.state === "error";
        return {
          id: call.id,
          name: call.name,
          state: failed ? "failed" : result?.state === "complete" ? "done" : "running",
        };
      }),
    ),
  );
  return Option.some({
    id: message.id,
    role: message.role,
    text: cutShort(texts.join("\n\n")),
    tools,
  });
};

/** One board agent and the newest messages of its conversation, oldest first. */
export interface EngineAgentTranscript {
  readonly agent: EngineBoardAgent;
  readonly messages: ReadonlyArray<ContextAgentTranscriptMessage>;
  readonly hasOlder: boolean;
  /** The agent's run still going, whose steps are not saved yet; null when none is. */
  readonly activeRunId: string | null;
}

/**
 * The board agent's newest `limit` messages. An agent the app does not have, or one a chat turn
 * started rather than the board, reads as unknown.
 */
export const readAgentTranscript = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  agent: { readonly subagentId: string; readonly limit: number },
): Effect.Effect<EngineRead<EngineAgentTranscript | null>> =>
  readSession(
    httpClient,
    appUrl,
    sessionId,
    `subagents/${encodeURIComponent(agent.subagentId)}?limit=${agent.limit}`,
    (body) =>
      Option.map(decodeTranscript(body), (page) =>
        Option.getOrNull(
          Option.map(boardAgent(page.subagent), (found) => ({
            agent: found,
            messages: page.messages.flatMap((message) =>
              Option.toArray(transcriptMessage(message)),
            ),
            hasOlder: page.older !== null,
            activeRunId: page.activeRun?.runId ?? null,
          })),
        ),
      ),
    ["session_not_found", "subagent_not_found"],
  );

const EngineDecisionKind = Schema.Union([
  Schema.TaggedStruct("IntegrationConflict", { files: Schema.Array(Schema.String) }),
  Schema.TaggedStruct("ImpactUnclear", {
    fromGoalVersion: Schema.Finite,
    toGoalVersion: Schema.Finite,
  }),
  Schema.TaggedStruct("RetryExhausted", { attempts: Schema.Finite }),
  Schema.TaggedStruct("ProtectedBranchMerge", {
    targetBranch: Schema.String,
    prAvailable: Schema.Boolean,
  }),
  Schema.TaggedStruct("MergeConflict", {
    targetBranch: Schema.String,
    files: Schema.Array(Schema.String),
  }),
  Schema.TaggedStruct("FileOverlap", {
    otherCardId: Schema.String,
    files: Schema.Array(Schema.String),
  }),
]);
type EngineDecisionKind = typeof EngineDecisionKind.Type;

/** `GET …/decisions`: each request decodes on its own, so one of a newer kind leaves out itself. */
const decodeDecisionList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
const decodeDecision = Schema.decodeUnknownOption(
  Schema.Struct({
    requestId: Schema.String,
    goalInstanceId: Schema.String,
    cardId: Schema.String,
    kind: EngineDecisionKind,
    factsSeq: Schema.Finite,
    factsChanged: Schema.Boolean,
    createdAt: Schema.Finite,
    state: Schema.Struct({ _tag: Schema.String }),
  }),
);

const isoTime = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));

/** A conflict lists every file; the panel shows the first ones and how many more. */
const MOST_FILES = 20;
const fileNames = (files: ReadonlyArray<string>) =>
  files.length <= MOST_FILES
    ? files.map(cutTitle)
    : [...files.slice(0, MOST_FILES).map(cutTitle), `+${files.length - MOST_FILES}`];
const count = (value: number) => Math.max(0, Math.trunc(value));

const asked = (
  question: ContextAgentDecisionQuestion,
  choices: ReadonlyArray<ContextAgentDecisionChoice>,
): Pick<ContextAgentDecision, "question" | "choices"> => ({ question, choices });

/** What a decision asks, and the answers it takes in the order the engine's own page offers them. */
const decisionQuestion = (kind: EngineDecisionKind) =>
  Match.valueTags(kind, {
    IntegrationConflict: ({ files }) =>
      asked(
        ContextAgentDecisionQuestion.cases.IntegrationConflict.make({
          files: fileNames(files),
        }),
        ["resolved", "rework", "stop"],
      ),
    ImpactUnclear: ({ fromGoalVersion, toGoalVersion }) =>
      asked(
        ContextAgentDecisionQuestion.cases.ImpactUnclear.make({
          fromGoalVersion: Math.trunc(fromGoalVersion),
          toGoalVersion: Math.trunc(toGoalVersion),
        }),
        ["continue", "replace", "stop"],
      ),
    RetryExhausted: ({ attempts }) =>
      asked(
        ContextAgentDecisionQuestion.cases.RetryExhausted.make({
          attempts: count(attempts),
        }),
        ["requeue", "stop"],
      ),
    ProtectedBranchMerge: ({ targetBranch, prAvailable }) =>
      asked(
        ContextAgentDecisionQuestion.cases.ProtectedBranchMerge.make({
          targetBranch,
          pullRequestAvailable: prAvailable,
        }),
        prAvailable ? ["create_pr", "manual_merge"] : ["manual_merge"],
      ),
    MergeConflict: ({ targetBranch, files }) =>
      asked(
        ContextAgentDecisionQuestion.cases.MergeConflict.make({
          targetBranch,
          files: fileNames(files),
        }),
        ["resolved", "stop"],
      ),
    FileOverlap: ({ otherCardId, files }) =>
      asked(
        ContextAgentDecisionQuestion.cases.FileOverlap.make({
          otherCardId,
          files: fileNames(files),
        }),
        ["wait", "proceed"],
      ),
  });

/** The cards' decisions that wait for a person, oldest first. */
export const readDecisions = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<ReadonlyArray<ContextAgentDecision>>> =>
  readSession(httpClient, appUrl, sessionId, "decisions", (body) =>
    Option.map(decodeDecisionList(body), (items) =>
      items
        .flatMap((item) => Option.toArray(decodeDecision(item)))
        .filter((request) => request.state._tag === "Pending")
        .toSorted((left, right) => left.createdAt - right.createdAt)
        .map((request): ContextAgentDecision => ({
          requestId: request.requestId,
          goalInstanceId: request.goalInstanceId,
          cardId: request.cardId,
          factsSeq: count(request.factsSeq),
          factsChanged: request.factsChanged,
          ...decisionQuestion(request.kind),
          askedAt: isoTime(request.createdAt),
        })),
    ),
  );

/** `GET …/approvals`: calls waiting for a person that could not pause their run. */
const decodeApprovalList = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.Unknown)),
);
const decodeApproval = Schema.decodeUnknownOption(
  Schema.Struct({
    id: Schema.String,
    requester: Schema.Struct({ _tag: Schema.String, subagentId: Schema.optional(Schema.String) }),
    toolName: Schema.String,
    argumentsJson: Schema.String,
    reason: Schema.String,
    askedBy: Schema.String,
    createdAt: Schema.Finite,
  }),
);
/** The argument that says most about what a call does, when the call has one. */
const decodeCallSubject = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      command: Schema.optional(Schema.String),
      cmd: Schema.optional(Schema.String),
      path: Schema.optional(Schema.String),
      file_path: Schema.optional(Schema.String),
      filePath: Schema.optional(Schema.String),
      url: Schema.optional(Schema.String),
      pattern: Schema.optional(Schema.String),
      query: Schema.optional(Schema.String),
    }),
  ),
);
const cutDetail = cutTo(300);

/** What a call would do in a line: its command, path or address, or else its arguments. */
const callDetail = (argumentsJson: string) => {
  const subject = Option.flatMap(decodeCallSubject(argumentsJson), (call) =>
    Option.fromNullishOr(
      call.command ??
        call.cmd ??
        call.path ??
        call.file_path ??
        call.filePath ??
        call.url ??
        call.pattern ??
        call.query,
    ),
  );
  return cutDetail(
    Option.getOrElse(subject, () => argumentsJson)
      .replace(/\s+/gu, " ")
      .trim(),
  );
};

/**
 * The tool calls of the conversation's agents that wait for a person, oldest first. An outside
 * agent's own requests are left out: they belong to a prompt, which asks them in the thread.
 */
export const readToolApprovals = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<ReadonlyArray<ContextAgentToolApproval>>> =>
  readSession(httpClient, appUrl, sessionId, "approvals", (body) =>
    Option.map(decodeApprovalList(body), (items) =>
      items
        .flatMap((item) => Option.toArray(decodeApproval(item)))
        .toSorted((left, right) => left.createdAt - right.createdAt)
        .flatMap(({ requester, ...approval }): ReadonlyArray<ContextAgentToolApproval> =>
          requester._tag === "subagent" && requester.subagentId !== undefined
            ? [
                {
                  id: approval.id,
                  subagentId: requester.subagentId,
                  toolName: cutTitle(approval.toolName),
                  detail: callDetail(approval.argumentsJson),
                  reason: cutDetail(approval.reason),
                  askedBy: approval.askedBy === "every_call" ? "every_call" : "review",
                  askedAt: isoTime(approval.createdAt),
                },
              ]
            : [],
        ),
    ),
  );

/** `POST …/subagents/:subagent/messages`: which way the message went, by the answer's tag. */
const decodeMessageSent = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ _tag: Schema.Literals(["Queued", "CardReopened", "SentToPlanner"]) }),
  ),
);

const DELIVERIES = {
  Queued: "queued",
  CardReopened: "card_reopened",
  SentToPlanner: "sent_to_planner",
} satisfies Record<string, ContextAgentCardAgentMessageDelivery>;

/** The app's refusals a person can act on; any other is `refused`. */
const REFUSALS = {
  subagent_not_found: "agent_not_found",
  session_not_found: "agent_not_found",
  agent_finished: "agent_finished",
  empty_message: "empty_message",
} satisfies Record<string, ContextAgentCommandError["reason"]>;

const commandError = (reason: ContextAgentCommandError["reason"], message: string) =>
  new ContextAgentCommandError({ reason, message });

/**
 * One command to the conversation: posts `body` to `path` and reads the answer with `accept`, by
 * its status and body. A refusal with one of `refusals` keeps its reason; any other is `refused`.
 */
const postCommand = <A>(
  httpClient: HttpClient.HttpClient,
  request: {
    readonly appUrl: string;
    readonly sessionId: string;
    readonly path: string;
    readonly body: object;
    /** What the refusal message names, as in "refused the message". */
    readonly what: string;
    readonly refusals: Readonly<Record<string, ContextAgentCommandError["reason"]>>;
    readonly accept: (status: number, body: string) => Option.Option<A>;
  },
): Effect.Effect<A, ContextAgentCommandError> =>
  Effect.scoped(
    HttpClientRequest.post(sessionUrl(request.appUrl, request.sessionId, request.path)).pipe(
      HttpClientRequest.bodyJsonUnsafe(request.body),
      httpClient.execute,
      Effect.flatMap((response) => Effect.map(response.text, (body) => ({ response, body }))),
    ),
  ).pipe(
    Effect.timeout(REQUEST_TIMEOUT),
    Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
    Effect.catchCause(() =>
      Effect.fail(commandError("unreachable", "The context-agent app did not answer.")),
    ),
    Effect.flatMap(({ response, body }) => {
      if (response.status >= 200 && response.status < 300) {
        return Effect.fromOption(request.accept(response.status, body)).pipe(
          Effect.mapError(() =>
            commandError("refused", "The context-agent app's answer was unreadable."),
          ),
        );
      }
      const refusal = Option.getOrNull(Option.map(decodeRefusal(body), ({ error }) => error));
      const reason =
        refusal !== null && Object.hasOwn(request.refusals, refusal)
          ? (request.refusals[refusal] ?? "refused")
          : "refused";
      return Effect.fail(
        commandError(
          reason,
          `The context-agent app refused ${request.what} (${response.status}${refusal === null ? "" : ` ${refusal}`}).`,
        ),
      );
    }),
  );

/** Sends a person's message to one of the conversation's agents. */
export const sendAgentMessage = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  message: { readonly subagentId: string; readonly text: string },
): Effect.Effect<ContextAgentCardAgentMessageDelivery, ContextAgentCommandError> =>
  postCommand(httpClient, {
    appUrl,
    sessionId,
    path: `subagents/${encodeURIComponent(message.subagentId)}/messages`,
    body: { text: message.text },
    what: "the message",
    refusals: REFUSALS,
    accept: (status, body) =>
      status === 201 || status === 202
        ? Option.map(decodeMessageSent(body), ({ _tag }) => DELIVERIES[_tag])
        : Option.none(),
  });

/**
 * Refusals that say what a person answered no longer waits: the decision closed or moved to
 * another Goal, the card left the Plan or stopped waiting for approval, or the tool call was
 * answered or timed out.
 */
const NOT_WAITING = {
  request_closed: "not_waiting",
  request_missing: "not_waiting",
  request_mismatch: "not_waiting",
  goal_superseded: "not_waiting",
  card_missing: "not_waiting",
  card_finished: "not_waiting",
  card_not_pending: "not_waiting",
  card_status_changed: "not_waiting",
  approval_not_pending: "not_waiting",
} satisfies Record<string, ContextAgentCommandError["reason"]>;

const DECISION_REFUSALS = {
  ...NOT_WAITING,
  facts_changed: "facts_changed",
  answer_conflict: "answer_conflict",
} satisfies Record<string, ContextAgentCommandError["reason"]>;

const anyAnswer = () => Option.some(undefined);

/**
 * Answers a card's decision for the facts the person saw. A 409 `facts_changed` means the request
 * has newer facts: the person looks again before answering.
 */
export const answerDecision = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  answer: Extract<ContextAgentCommand, { readonly _tag: "AnswerDecision" }>,
): Effect.Effect<void, ContextAgentCommandError> =>
  postCommand(httpClient, {
    appUrl,
    sessionId,
    path: `decisions/${encodeURIComponent(answer.requestId)}`,
    body: {
      goalInstanceId: answer.goalInstanceId,
      cardId: answer.cardId,
      factsSeq: answer.factsSeq,
      answer: { _tag: answer.kind, choice: answer.choice },
    },
    what: "the answer",
    refusals: DECISION_REFUSALS,
    accept: anyAnswer,
  });

/** `POST …/kanban`: a board change applied (200), or stored for the Goal's planner (202). */
const decodeBoardChange = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ _tag: Schema.Literals(["Applied", "Requested"]) })),
);
const decodeLoopRestarted = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ restarted: Schema.Literal(true) })),
);

/** What a person does to a card or the board's loop, as `POST …/kanban` takes it. */
export type EngineKanbanCommand =
  | { readonly _tag: "Approve"; readonly cardId: string }
  | { readonly _tag: "Cancel"; readonly cardId: string }
  | { readonly _tag: "RestartLoop" };

/**
 * Approves or cancels a card, or restarts the board's loop. A card's answer says whether the
 * change applied or waits for the Goal's planner, which settles a change to a running card.
 */
export const changeKanban = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  command: EngineKanbanCommand,
): Effect.Effect<"applied" | "requested", ContextAgentCommandError> =>
  postCommand(httpClient, {
    appUrl,
    sessionId,
    path: "kanban",
    body: command,
    what: command._tag === "RestartLoop" ? "the restart" : "the card change",
    refusals: NOT_WAITING,
    accept: (_status, body) =>
      command._tag === "RestartLoop"
        ? Option.as(decodeLoopRestarted(body), "applied" as const)
        : Option.map(decodeBoardChange(body), ({ _tag }) =>
            _tag === "Applied" ? ("applied" as const) : ("requested" as const),
          ),
  });

/** Answers a board agent's tool call that waits for a person. */
export const answerToolApproval = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  answer: { readonly approvalId: string; readonly approved: boolean },
): Effect.Effect<void, ContextAgentCommandError> =>
  postCommand(httpClient, {
    appUrl,
    sessionId,
    path: `approvals/${encodeURIComponent(answer.approvalId)}`,
    body: { approved: answer.approved },
    what: "the answer",
    refusals: NOT_WAITING,
    accept: anyAnswer,
  });
