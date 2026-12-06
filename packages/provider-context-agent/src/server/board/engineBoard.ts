/**
 * The context-agent app's HTTP API for one conversation's board: its subagents, whether its Goal
 * runs as a kanban board, and the Plan's cards. Decoding is lenient, so an app older or newer than
 * this client reads as much as it can instead of failing the board.
 */
import { ContextAgentBoardAgentRole, type ContextAgentBoardAgentStatus } from "@t3tools/contracts";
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

const readSession = <A>(
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
  path: string,
  decode: (body: string) => Option.Option<A>,
): Effect.Effect<EngineRead<A>> =>
  Effect.scoped(
    httpClient
      .execute(
        HttpClientRequest.get(
          `${normalizeAppUrl(appUrl)}/api/sessions/${encodeURIComponent(sessionId)}/${path}`,
        ),
      )
      .pipe(
        Effect.flatMap((response) =>
          Effect.map(response.text, (body): EngineRead<A> => {
            if (response.status === 404) {
              return Option.exists(
                decodeRefusal(body),
                ({ error }) => error === "session_not_found",
              )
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

/** The conversation's agents that its board started, oldest first. */
export const readBoardAgents = (
  httpClient: HttpClient.HttpClient,
  appUrl: string,
  sessionId: string,
): Effect.Effect<EngineRead<ReadonlyArray<EngineBoardAgent>>> =>
  readSession(httpClient, appUrl, sessionId, "subagents", (body) =>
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
