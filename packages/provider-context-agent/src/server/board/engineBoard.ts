/**
 * The context-agent app's HTTP API for one conversation's board: its subagents, its Goal, whether
 * the Goal runs as a kanban board, and the Plan's cards. Decoding is lenient, so an app older or
 * newer than this client reads as much as it can instead of failing the board.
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
  ContextAgentCommandError,
  type ContextAgentGoalMerge,
  type ContextAgentGoalMergeState,
  ContextAgentGoalStatus,
  type ContextAgentOutcomeState,
  ContextAgentReadError,
  type ContextAgentTranscriptMessage,
  type ContextAgentTranscriptTool,
} from "@t3tools/contracts";
import * as Arr from "effect/Array";
import * as Effect from "effect/Effect";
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
const sessionUrl = (appUrl: string, sessionId: string, path: string) =>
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
 * The conversation's agents that its board started, oldest first. The brief list leaves out all but
 * the start of each task and answer, which the board does not show and which make the full list
 * hundreds of kilobytes; an app older than the option answers the full list.
 */
export const readBoardAgents = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<ReadonlyArray<EngineBoardAgent>>> =>
  readSession(httpClient, appUrl, sessionId, "subagents?brief=1", (body) =>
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
    }),
  ),
);

const cutShort = (text: string) =>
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
          })),
        ),
      ),
    ["session_not_found", "subagent_not_found"],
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

/** Sends a person's message to one of the conversation's agents. */
export const sendAgentMessage = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  message: { readonly subagentId: string; readonly text: string },
): Effect.Effect<ContextAgentCardAgentMessageDelivery, ContextAgentCommandError> =>
  Effect.scoped(
    HttpClientRequest.post(
      sessionUrl(appUrl, sessionId, `subagents/${encodeURIComponent(message.subagentId)}/messages`),
    ).pipe(
      HttpClientRequest.bodyJsonUnsafe({ text: message.text }),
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
      if (response.status === 201 || response.status === 202) {
        return Option.match(decodeMessageSent(body), {
          onNone: () =>
            Effect.fail(commandError("refused", "The context-agent app's answer was unreadable.")),
          onSome: ({ _tag }) => Effect.succeed(DELIVERIES[_tag]),
        });
      }
      const refusal = Option.getOrNull(Option.map(decodeRefusal(body), ({ error }) => error));
      const reason =
        refusal !== null && Object.hasOwn(REFUSALS, refusal)
          ? REFUSALS[refusal as keyof typeof REFUSALS]
          : "refused";
      return Effect.fail(
        commandError(
          reason,
          `The context-agent app refused the message (${response.status}${refusal === null ? "" : ` ${refusal}`}).`,
        ),
      );
    }),
  );
