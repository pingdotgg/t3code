/**
 * A board agent's run as it goes, read from the engine's run events
 * (`GET …/subagents/:subagent/runs/:run/events`), as the chat follows a run of its own: the text and
 * tool calls of the step in progress show before the step is saved.
 */
import type { ContextAgentTranscriptMessage, ContextAgentTranscriptTool } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Filter from "effect/Filter";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";

import { sessionUrl } from "./engineBoard.ts";

/** The steps a run wrote so far, oldest first, each under the id its saved message takes. */
export interface LiveAgentRun {
  readonly runId: string;
  readonly messages: ReadonlyArray<ContextAgentTranscriptMessage>;
}

export interface FollowAgentRunTarget {
  readonly appUrl: string;
  readonly sessionId: string;
  readonly subagentId: string;
  readonly runId: string;
}

export interface FollowAgentRunOptions {
  /** How long events gather before the next state goes out; text arrives a few words at a time. */
  readonly flushEvery?: Duration.Input;
  readonly reconnectDelay?: Duration.Input;
}

const FLUSH_EVERY = Duration.millis(100);
const RECONNECT_DELAY = Duration.seconds(1);
/** A run that keeps dropping its connection is left to the saved transcript. */
const RECONNECTS = 5;

/** The events the panel shows; the rest of the run's events change nothing it shows. */
const RunEventData = Schema.Union([
  Schema.Struct({ type: Schema.Literal("TEXT_MESSAGE_START"), messageId: Schema.String }),
  Schema.Struct({
    type: Schema.Literal("TEXT_MESSAGE_CONTENT"),
    messageId: Schema.String,
    delta: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal("TOOL_CALL_START"),
    toolCallId: Schema.String,
    toolCallName: Schema.String,
    parentMessageId: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("TOOL_CALL_RESULT"),
    toolCallId: Schema.String,
    content: Schema.String,
  }),
]);
type RunEventData = typeof RunEventData.Type;
const decodeRunEvent = Schema.decodeUnknownOption(Schema.fromJsonString(RunEventData));

/** A failed call answers the model with its failure as JSON, as the app's ACP bridge reads it. */
const decodeToolFailure = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ error: Schema.String })),
);

type Messages = ReadonlyArray<ContextAgentTranscriptMessage>;

/** Changes message `id`, which is added when the run names it for the first time. */
const writing = (
  messages: Messages,
  id: string,
  change: (message: ContextAgentTranscriptMessage) => ContextAgentTranscriptMessage,
): Messages => {
  const index = messages.findIndex((message) => message.id === id);
  return index < 0
    ? [...messages, change({ id, role: "assistant", text: "", tools: [] })]
    : messages.map((message, at) => (at === index ? change(message) : message));
};

const toolEnded = (
  messages: Messages,
  toolCallId: string,
  state: ContextAgentTranscriptTool["state"],
): Messages =>
  messages.map((message) =>
    message.tools.some((tool) => tool.id === toolCallId)
      ? {
          ...message,
          tools: message.tools.map((tool) => (tool.id === toolCallId ? { ...tool, state } : tool)),
        }
      : message,
  );

/** The messages after one event of the run. */
export const applyRunEvent = (messages: Messages, event: RunEventData): Messages => {
  switch (event.type) {
    case "TEXT_MESSAGE_START":
      return writing(messages, event.messageId, (message) => message);
    case "TEXT_MESSAGE_CONTENT":
      return writing(messages, event.messageId, (message) => ({
        ...message,
        text: message.text + event.delta,
      }));
    case "TOOL_CALL_START":
      return writing(messages, event.parentMessageId ?? event.toolCallId, (message) => ({
        ...message,
        tools: [
          ...message.tools,
          { id: event.toolCallId, name: event.toolCallName, state: "running" },
        ],
      }));
    case "TOOL_CALL_RESULT":
      return toolEnded(
        messages,
        event.toolCallId,
        Option.isSome(decodeToolFailure(event.content)) ? "failed" : "done",
      );
  }
};

/** One SSE frame: what the app named the event, its id, and its data. */
interface Frame {
  readonly event: string;
  readonly id: string;
  readonly data: string;
}

/** Reads SSE lines a frame at a time; comments and frames without data are skipped. */
function frameReader() {
  let event = "";
  let id = "";
  let data: Array<string> = [];
  return (line: string): ReadonlyArray<Frame> => {
    if (line === "") {
      const frame = { event: event === "" ? "message" : event, id, data: data.join("\n") };
      event = "";
      id = "";
      data = [];
      return frame.data === "" ? [] : [frame];
    }
    if (line.startsWith(":")) return [];
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /u, "");
    if (field === "event") event = value;
    else if (field === "id") id = value;
    else if (field === "data") data.push(value);
    return [];
  };
}

/** The connection dropped before the run's log ended: it is opened again after the last event. */
class ConnectionLost extends Schema.TaggedError<
  ConnectionLost,
  { readonly brand: unique symbol }
>()("ConnectionLost", {}) {}

/**
 * The run's state after each burst of its events, from its start. The stream ends with the run's
 * log, or when the app refuses the run or loses its log; the saved transcript shows the run then.
 */
export const followAgentRun = (
  httpClient: HttpClient.HttpClient,
  target: FollowAgentRunTarget,
  options: FollowAgentRunOptions = {},
): Stream.Stream<LiveAgentRun> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const lastRead = yield* Ref.make("-1");
      const path = `subagents/${encodeURIComponent(target.subagentId)}/runs/${encodeURIComponent(target.runId)}/events`;
      // Each connection reads on from the last event the one before it read.
      const connection = Stream.unwrap(
        Effect.gen(function* () {
          const after = yield* Ref.get(lastRead);
          const response = yield* httpClient
            .execute(
              HttpClientRequest.get(sessionUrl(target.appUrl, target.sessionId, path)).pipe(
                HttpClientRequest.setUrlParam("after", after),
                HttpClientRequest.setHeaders({ accept: "text/event-stream" }),
              ),
            )
            .pipe(Effect.mapError(() => ConnectionLost.make({})));
          // A refused run is not this agent's, or its log is gone: nothing more will come.
          if (response.status !== 200) return Stream.empty;
          return response.stream.pipe(
            Stream.mapError(() => ConnectionLost.make({})),
            Stream.decodeText,
            Stream.splitLines,
            Stream.map(frameReader()),
            Stream.flattenIterable,
          );
        }),
      );
      const initial = (): LiveAgentRun => ({ runId: target.runId, messages: [] });
      return connection.pipe(
        // Any other event is the app's failure event: the run's log could not be read.
        Stream.takeWhile((frame) => frame.event === "message"),
        Stream.tap((frame) => Ref.set(lastRead, frame.id)),
        Stream.retry(
          Schedule.max([
            Schedule.spaced(options.reconnectDelay ?? RECONNECT_DELAY),
            Schedule.recurs(RECONNECTS),
          ]),
        ),
        Stream.catchCause(() => Stream.empty),
        Stream.filterMap(Filter.fromPredicateOption((frame: Frame) => decodeRunEvent(frame.data))),
        Stream.groupedWithin(256, options.flushEvery ?? FLUSH_EVERY),
        Stream.scan(initial, (run, events) => ({
          ...run,
          messages: events.reduce(applyRunEvent, run.messages),
        })),
        // The empty state before any event shows nothing new.
        Stream.drop(1),
      );
    }),
  );
