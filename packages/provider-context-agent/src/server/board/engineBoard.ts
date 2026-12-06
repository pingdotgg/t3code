/**
 * The context-agent app's HTTP API for one conversation's board: its subagents, whether its Goal
 * runs as a kanban board, and the Plan's cards. Decoding is lenient, so an app older or newer than
 * this client reads as much as it can instead of failing the board.
 */
import {
  ContextAgentBoardAgentRole,
  type ContextAgentBoardAgentStatus,
  type ContextAgentCardAgentMessageDelivery,
  ContextAgentCommandError,
  type ContextAgentTranscriptMessage,
  type ContextAgentTranscriptTool,
} from "@t3tools/contracts";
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

/** `GET /api/sessions/:session/kanban`: the Goal running as a board, if one does. */
const decodeKanban = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      active: Schema.Boolean,
      goalInstanceId: Schema.optional(Schema.String),
    }),
  ),
);

/** `GET /api/sessions/:session/board`: the Plan's cards; only their titles are read. */
const decodeBoard = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      cards: Schema.Array(
        Schema.Struct({ card: Schema.Struct({ id: Schema.String, title: Schema.String }) }),
      ),
    }),
  ),
);

const decodeRefusal = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

const sessionUrl = (appUrl: string, sessionId: string, path: string) =>
  `${normalizeAppUrl(appUrl)}/api/sessions/${encodeURIComponent(sessionId)}/${path}`;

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

/** The Goal the conversation runs as a kanban board, or null when none runs. */
export const readActiveGoal = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<string | null>> =>
  readSession(httpClient, appUrl, sessionId, "kanban", (body) =>
    Option.map(decodeKanban(body), (kanban) =>
      kanban.active ? (kanban.goalInstanceId ?? null) : null,
    ),
  );

/** The titles of the cards on the conversation's Plan, by card id. */
export const readCardTitles = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<ReadonlyMap<string, string>>> =>
  readSession(httpClient, appUrl, sessionId, "board", (body) =>
    Option.map(
      decodeBoard(body),
      (board) => new Map(board.cards.map(({ card }) => [card.id, card.title])),
    ),
  );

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
