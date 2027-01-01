// Generate endpoints return 403 on the free tier; use and remove a temporary prompt session.
import { AbsolutePath, Location, Model, Provider, Session } from "@opencode/client/effect";
import { TextGenerationError } from "@t3tools/contracts/git";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as P from "effect/Predicate";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { isProviderNativeImageAttachment } from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as OpenCode2Server from "./OpenCode2Server.ts";
import * as PromptImages from "./promptImages.ts";
import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import { isClaudeAllowanceExhausted } from "@t3tools/provider-core/server/textGenerationUtils";
import { httpFailureDetail, isServerFault } from "../requestFailure.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

const isTextGenerationError = Schema.is(TextGenerationError);

const GENERATION_TIMEOUT = "3 minutes";
const MODEL_DISCOVERY_TIMEOUT = "10 seconds";

// Free models refuse denied read/shell permissions; ask and reject requests as they arrive.
const GENERATION_PERMISSIONS = [{ action: "*", resource: "*", effect: "ask" }] as const;

// Provider error text stays in cause, outside detail.
type Outcome =
  | { readonly _tag: "text"; readonly text: string }
  | {
      readonly _tag: "failed";
      readonly detail: string;
      readonly usageLimit?: boolean;
      readonly cause?: unknown;
    };

const spent = (detail: string) => ({ detail, usageLimit: true });

const executionFailure = (error: {
  readonly type: string;
  readonly message: string;
  readonly status?: number | undefined;
  readonly response?: { readonly body?: string | undefined } | undefined;
}) => {
  switch (error.type) {
    case "provider.free-limit":
      return spent(
        "OpenCode's free usage limit was reached. Connect a provider in OpenCode or switch models.",
      );
    case "provider.go-active":
      return spent("OpenCode's free usage limit was reached. Switch to an OpenCode Go model.");
    case "provider.go-limit":
      return spent(
        "Your OpenCode Go usage limit was reached. Try again later or switch to a free model.",
      );
    case "provider.chatgpt-workspace-limit":
      return spent(
        "Your ChatGPT workspace limit was reached. Ask your workspace admin to raise it.",
      );
    case "provider.budget-limit":
      return spent(
        "Your OpenCode workspace spending limit was reached. All workspace models are paused until it resets.",
      );
    case "provider.model-budget-limit":
      return spent("This model's spending limit was reached. Switch to another model.");
    case "provider.chatgpt-limit":
    case "provider.quota":
      // An empty balance is a quota error too, told apart only by its HTTP 402.
      return error.status === 402
        ? { detail: httpFailureDetail(402) }
        : spent(
            "Your usage limit with the model provider was reached. Switch models or try again later.",
          );
    case "provider.auth":
    case "provider.go-access":
      return { detail: httpFailureDetail(401) };
    case "provider.rate-limit":
      return { detail: httpFailureDetail(429, isServerFault(error.response?.body)) };
    case "provider.no-route":
      return { detail: "The selected model is not available. Choose another model." };
    case "aborted":
      return { detail: "OpenCode stopped the generation." };
    default:
      return {
        detail:
          error.status === undefined
            ? "OpenCode could not generate the text."
            : httpFailureDetail(error.status, isServerFault(error.response?.body)),
        usageLimit:
          error.type === "provider.unknown" &&
          error.status !== 402 &&
          isClaudeAllowanceExhausted(error.message),
      };
  }
};

const runOnServer = Effect.fn("Opencode2TextGeneration.runOnServer")(function* (
  connection: OpenCode2Server.OpenCode2Connection,
  input: TextGenerationOperations.Request<Schema.Top>,
) {
  const { resolveAttachmentPath } = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const { client } = connection;
  const parsed = OpenCodeRuntime.parseOpenCodeModelSlug(input.modelSelection.model);
  if (parsed === null) {
    return yield* new TextGenerationError({
      operation: input.operation,
      detail: "OpenCode model selection must use the 'provider/model' format.",
    });
  }
  const variant = OpenCodeRuntime.openCodeVariant(input.modelSelection);
  const outcome = yield* Deferred.make<Outcome>();
  let sessionId: string | undefined;
  const texts = new Map<string, string>();
  // Subscribed first: the stream is volatile, and the reply arrives on it.
  const events = yield* connection.events;
  yield* events.pipe(
    Stream.runForEach((event) => {
      // An execution end a newer server sent in a shape this build cannot
      // read still ends the generation, as it ends a turn in the adapter.
      if (event.type === "unreadable.execution.ended") {
        if (event.sessionID !== sessionId) return Effect.void;
        return Deferred.succeed(
          outcome,
          event.executionType === "session.execution.succeeded"
            ? { _tag: "text", text: [...texts.values()].join("\n").trim() }
            : {
                _tag: "failed",
                detail: "OpenCode ended the generation in a way this version cannot read.",
                cause: event,
              },
        );
      }
      if (
        sessionId === undefined ||
        !("data" in event) ||
        !("sessionID" in event.data) ||
        event.data.sessionID !== sessionId
      ) {
        return Effect.void;
      }
      switch (event.type) {
        case "session.text.ended":
          texts.set(`${event.data.assistantMessageID}:${event.data.ordinal}`, event.data.text);
          return Effect.void;
        case "permission.asked":
          return client.permission
            .reply({
              sessionID: event.data.sessionID,
              requestID: event.data.id,
              decision: "reject",
              message: "Tools are not available while generating text.",
            })
            .pipe(Effect.ignore({ log: true }));
        case "session.execution.succeeded":
          return Deferred.succeed(outcome, {
            _tag: "text",
            text: [...texts.values()].join("\n").trim(),
          });
        case "session.execution.failed":
          return Deferred.succeed(outcome, {
            _tag: "failed",
            ...executionFailure(event.data.error),
            cause: event.data.error,
          });
        case "session.execution.interrupted":
          return Deferred.succeed(outcome, {
            _tag: "failed",
            detail: "OpenCode stopped the generation.",
          });
        default:
          return Effect.void;
      }
    }),
    // The reply only arrives on this stream, so a lost stream ends the wait.
    Effect.exit,
    Effect.flatMap((exit) =>
      Deferred.succeed(outcome, {
        _tag: "failed",
        detail: "The OpenCode event stream was lost.",
        cause: exit,
      }),
    ),
    Effect.forkScoped,
  );
  // The limit covers creating the session and sending the prompt as well, since
  // either request can stall while the event stream stays connected.
  const generate = Effect.gen(function* () {
    const session = yield* client.session.create({
      title: `T3 Code ${input.operation}`,
      location: Location.PublicRef.make({ directory: AbsolutePath.make(input.cwd) }),
      model: Model.Ref.make({
        providerID: Provider.ID.make(parsed.providerID),
        id: Model.ID.make(parsed.modelID),
        ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
      }),
      permissions: GENERATION_PERMISSIONS,
    });
    sessionId = session.id;
    yield* Effect.addFinalizer(() =>
      client.session
        .remove({ sessionID: session.id })
        .pipe(Effect.timeout("5 seconds"), Effect.ignore({ log: true })),
    );
    const images: Array<PromptImages.PromptImage> = [];
    // As in the adapter: an external server may not share T3's attachment directory, and
    // OpenCode rejects the whole prompt if an attached file is missing.
    for (const attachment of connection.external ? [] : (input.attachments ?? [])) {
      if (!isProviderNativeImageAttachment(attachment)) continue;
      const path = resolveAttachmentPath(attachment);
      if (path === null) continue;
      const exists = yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
      if (exists) images.push({ path, name: attachment.name });
    }
    yield* PromptImages.promptWithoutDamagedImages(images, ({ images }) =>
      client.session.prompt({
        sessionID: session.id,
        text: input.prompt,
        ...PromptImages.promptImageFiles(images),
      }),
    );
    return yield* Deferred.await(outcome);
  });
  const result = yield* generate.pipe(
    Effect.timeoutOrElse({
      duration: GENERATION_TIMEOUT,
      orElse: () =>
        (sessionId === undefined
          ? Effect.void
          : client.session
              .interrupt({ sessionID: Session.ID.make(sessionId) })
              .pipe(Effect.timeout("5 seconds"), Effect.ignore)
        ).pipe(
          Effect.as<Outcome>({
            _tag: "failed",
            detail: "OpenCode did not finish generating in time.",
          }),
        ),
    }),
  );
  if (result._tag === "failed") {
    return yield* new TextGenerationError({
      operation: input.operation,
      detail: result.detail,
      ...(result.usageLimit ? { usageLimit: true } : {}),
      ...(result.cause === undefined ? {} : { cause: result.cause }),
    });
  }
  if (result.text.length === 0) {
    return yield* new TextGenerationError({
      operation: input.operation,
      detail: "OpenCode returned empty output.",
    });
  }
  return result.text;
}, Effect.scoped);

// A cold server fails a prompt whose model it has not discovered yet with the error of a missing one.
const isModelUnavailable = (error: { readonly cause?: unknown }) =>
  P.hasProperty(error.cause, "type") && error.cause.type === "provider.no-route";

const awaitListedModel = Effect.fnUntraced(function* (
  { client }: OpenCode2Server.OpenCode2Connection,
  input: TextGenerationOperations.Request<Schema.Top>,
) {
  const listed = yield* client.model.list({ location: { directory: input.cwd } }).pipe(
    Effect.map((models) =>
      models.data.some((model) => `${model.providerID}/${model.id}` === input.modelSelection.model),
    ),
    Effect.repeat({ until: (found) => found, schedule: Schedule.spaced("250 millis") }),
    Effect.timeoutOption(MODEL_DISCOVERY_TIMEOUT),
    Effect.orElseSucceed(() => Option.none()),
  );
  return Option.isSome(listed);
});

export const make = Effect.fn("OpenCode2TextGeneration.make")(function* () {
  const server = yield* OpenCode2Server.OpenCode2Server;
  const host = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const run: TextGenerationOperations.Runner = (input) =>
    server
      .withConnection((connection) =>
        runOnServer(connection, input).pipe(
          Effect.catchIf(isModelUnavailable, (error) =>
            awaitListedModel(connection, input).pipe(
              Effect.flatMap((listed) =>
                listed ? runOnServer(connection, input) : Effect.fail(error),
              ),
            ),
          ),
        ),
      )
      .pipe(
        Effect.provideService(ProviderHost.ProviderHost, host),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.mapError((cause) =>
          isTextGenerationError(cause)
            ? cause
            : new TextGenerationError({
                operation: input.operation,
                detail: "OpenCode text generation failed.",
                cause,
              }),
        ),
        Effect.flatMap((raw) => TextGenerationOperations.decodeJsonReply(input, "OpenCode", raw)),
      );
  return TextGenerationOperations.fromRunner(
    "OpenCode2TextGeneration",
    TextGenerationOperations.withoutInvestigation("OpenCode", run),
  );
});
