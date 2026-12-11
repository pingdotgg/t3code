import { SlackChannelId, SlackError, SlackTs, SlackUserId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as ProcessRunner from "../processRunner.ts";

import {
  decodeGatewayStderr,
  decodeJson,
  exitError,
  makeProcess,
  outputFailureMessage,
  resultError,
  stripGatewayFrames,
} from "./SlackGatewayCli.ts";

export const SLACK_WRITE_TOOLS = [
  "slack_post_message",
  "slack_reply_to_thread",
  "slack_draft_message",
  "slack_open_dm",
  "slack_find_user",
] as const;

export class SlackDraftExists extends Schema.TaggedError<SlackDraftExists>()(
  "SlackDraftExists",
  {},
) {}

const isAttachedDraft = Schema.is(
  Schema.Struct({ ok: Schema.Literal(false), error: Schema.Literal("attached_draft_exists") }),
);
const MissingUser = Schema.Struct({
  ok: Schema.Literal(false),
  error: Schema.Literal("users_not_found"),
});
const isMissingUser = Schema.is(MissingUser);
const Success = Schema.Struct({ ok: Schema.Literal(true) });
const decodeDraft = Schema.decodeUnknownResult(Success);
const decodeMessage = Schema.decodeUnknownResult(
  Schema.Struct({
    ...Success.fields,
    ts: SlackTs,
    permalink: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);
const decodeDm = Schema.decodeUnknownResult(
  Schema.Struct({ ...Success.fields, channel: Schema.Struct({ id: SlackChannelId }) }),
);
const decodeUser = Schema.decodeUnknownResult(
  Schema.Union([
    MissingUser,
    Schema.Struct({
      ...Success.fields,
      user: Schema.NullOr(
        Schema.Struct({
          id: SlackUserId,
          name: Schema.String,
          real_name: Schema.optional(Schema.String),
        }),
      ),
    }),
  ]),
);

const failedAfterSpawn = Schema.is(
  Schema.Union([
    ProcessRunner.ProcessStdinError,
    ProcessRunner.ProcessOutputLimitError,
    ProcessRunner.ProcessReadError,
  ]),
);

export type SlackWriteTool = (typeof SLACK_WRITE_TOOLS)[number];

const MESSAGE_TOOLS: ReadonlyArray<SlackWriteTool> = [
  "slack_post_message",
  "slack_reply_to_thread",
  "slack_draft_message",
];
const leavesMessage = (tool: SlackWriteTool) => MESSAGE_TOOLS.includes(tool);

interface SlackWriteToolArgs {
  readonly slack_post_message: { readonly channel_id: string; readonly text: string };
  readonly slack_reply_to_thread: {
    readonly channel_id: string;
    readonly thread_ts: string;
    readonly text: string;
  };
  readonly slack_draft_message: {
    readonly channel_id: string;
    readonly thread_ts?: string | undefined;
    readonly text: string;
  };
  readonly slack_open_dm: { readonly user_id: string };
  readonly slack_find_user: { readonly email: string };
}

export type SlackWriteArgs<T extends SlackWriteTool> = SlackWriteToolArgs[T];

// Slack may already hold the message, so this must not read as a refusal.
const unknownOutcome = (message: string) => new SlackError({ reason: "unavailable", message });

type WriteError = SlackError | SlackDraftExists;
type MessageInput = { readonly channelId: string; readonly text: string };
type MessageResult = { readonly ts: SlackTs; readonly permalink: string | null };

/** Runs one allowlisted write tool and returns its raw tool body, with failures already mapped. */
export type SlackWriteCall = <T extends SlackWriteTool>(
  tool: T,
  args: SlackWriteArgs<T>,
) => Effect.Effect<unknown, WriteError>;

export class SlackWriter extends Context.Service<
  SlackWriter,
  {
    readonly postMessage: (input: MessageInput) => Effect.Effect<MessageResult, WriteError>;
    readonly replyToThread: (
      input: MessageInput & { readonly threadTs: string },
    ) => Effect.Effect<MessageResult, WriteError>;
    readonly draftMessage: (
      input: MessageInput & { readonly threadTs?: string | undefined },
    ) => Effect.Effect<void, WriteError>;
    readonly openDm: (input: {
      readonly userId: string;
    }) => Effect.Effect<{ readonly channelId: SlackChannelId }, WriteError>;
    readonly findUserByEmail: (input: {
      readonly email: string;
    }) => Effect.Effect<
      { readonly slackUserId: SlackUserId; readonly name: string } | null,
      WriteError
    >;
  }
>()("t3/slack/SlackWriter") {}

export const make = (call: SlackWriteCall): Effect.Effect<SlackWriter["Service"]> =>
  Effect.sync(() => {
    const decoded = <T extends SlackWriteTool, A>(
      tool: T,
      args: SlackWriteArgs<T>,
      decode: (body: unknown) => Result.Result<A, Schema.SchemaError>,
    ) =>
      call(tool, args).pipe(
        Effect.flatMap((body) => {
          const result = decode(body);
          if (Result.isSuccess(result)) return Effect.succeed(result.success);
          const message = `Slack gateway call to ${tool} returned a result that could not be read.`;
          return Effect.fail(
            leavesMessage(tool)
              ? unknownOutcome(message)
              : new SlackError({ reason: "failed", message }),
          );
        }),
      );

    const postMessage = Effect.fn("SlackWriter.postMessage")(function* (input: MessageInput) {
      const result = yield* decoded(
        "slack_post_message",
        { channel_id: input.channelId, text: input.text },
        decodeMessage,
      );
      return { ts: result.ts, permalink: result.permalink ?? null };
    });

    const replyToThread = Effect.fn("SlackWriter.replyToThread")(function* (
      input: MessageInput & { readonly threadTs: string },
    ) {
      const result = yield* decoded(
        "slack_reply_to_thread",
        { channel_id: input.channelId, thread_ts: input.threadTs, text: input.text },
        decodeMessage,
      );
      return { ts: result.ts, permalink: result.permalink ?? null };
    });

    const draftMessage = Effect.fn("SlackWriter.draftMessage")(function* (
      input: MessageInput & { readonly threadTs?: string | undefined },
    ) {
      yield* decoded(
        "slack_draft_message",
        { channel_id: input.channelId, thread_ts: input.threadTs, text: input.text },
        decodeDraft,
      );
    });

    const openDm = Effect.fn("SlackWriter.openDm")(function* (input: { readonly userId: string }) {
      const result = yield* decoded("slack_open_dm", { user_id: input.userId }, decodeDm);
      return { channelId: result.channel.id };
    });

    const findUserByEmail = Effect.fn("SlackWriter.findUserByEmail")(function* (input: {
      readonly email: string;
    }) {
      const result = yield* decoded("slack_find_user", { email: input.email }, decodeUser);
      if (!result.ok || result.user === null) return null;
      return { slackUserId: result.user.id, name: result.user.real_name || result.user.name };
    });

    return SlackWriter.of({ postMessage, replyToThread, draftMessage, openDm, findUserByEmail });
  });

const makeGatewayCall = Effect.fnUntraced(function* (command: Effect.Effect<string>) {
  const run = yield* makeProcess({
    command,
    tools: SLACK_WRITE_TOOLS,
    oneShotTools: MESSAGE_TOOLS,
  });

  const call: SlackWriteCall = Effect.fn("SlackWriter.call")(function* <T extends SlackWriteTool>(
    tool: T,
    args: SlackWriteArgs<T>,
  ): Effect.fn.Return<unknown, WriteError> {
    const output = yield* run(tool, args).pipe(
      Effect.mapError((error) =>
        leavesMessage(tool) && failedAfterSpawn(error.cause)
          ? unknownOutcome(error.message)
          : error,
      ),
    );
    const { code, stdout, stderr } = output;
    const message = outputFailureMessage(tool, output);
    const json = decodeJson(stdout);
    const body = Result.isSuccess(json) ? json.success : undefined;

    for (const candidate of [body, decodeGatewayStderr(stderr)]) {
      if (isAttachedDraft(candidate)) return yield* new SlackDraftExists();
      if (tool === "slack_find_user" && (code === 0 || code === 3) && isMissingUser(candidate)) {
        return candidate;
      }
      const error = resultError(candidate, message);
      if (error !== undefined) return yield* error;
    }

    if (code === 0 && Result.isSuccess(json)) return stripGatewayFrames(body);
    const error = exitError(code, message);
    return yield* leavesMessage(tool) && error.reason === "failed"
      ? unknownOutcome(message)
      : error;
  });
  return call;
});

export const layer = (options: { readonly command: Effect.Effect<string> }) =>
  Layer.effect(SlackWriter, makeGatewayCall(options.command).pipe(Effect.flatMap(make)));
