// Generate endpoints return 403 on the free tier; use and remove a temporary prompt session.
import { AbsolutePath, Location, Model, Provider, Session } from "@opencode/client/effect";
import { TextGenerationError } from "@t3tools/contracts";
import * as NodeURL from "node:url";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { isProviderNativeImageAttachment } from "@t3tools/provider-core/server/attachmentPrompt";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as OpenCode2Server from "./OpenCode2Server.ts";
import * as OpenCodeRuntime from "../OpenCodeRuntime.ts";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";

const isTextGenerationError = Schema.is(TextGenerationError);

const GENERATION_TIMEOUT_MS = 3 * 60 * 1000;

// Free models refuse denied read/shell permissions; ask and reject requests as they arrive.
const GENERATION_PERMISSIONS = [{ action: "*", resource: "*", effect: "ask" }] as const;

// Provider error text stays in cause, outside detail.
type Outcome =
  | { readonly _tag: "text"; readonly text: string }
  | {
      readonly _tag: "failed";
      readonly detail: string;
      readonly cause?: unknown;
      readonly retry?: boolean;
    };

const LIMIT_TYPES = new Set([
  "provider.rate-limit",
  "provider.go-limit",
  "provider.chatgpt-limit",
  "provider.chatgpt-workspace-limit",
  "provider.budget-limit",
  "provider.model-budget-limit",
]);

const failedExecutionDetail = (error: {
  readonly type: string;
  readonly status?: number | undefined;
}) => {
  if (error.type === "provider.free-limit") {
    return "OpenCode's free usage limit was reached. Connect a provider in OpenCode or switch models.";
  }
  if (
    error.type === "provider.auth" ||
    error.type === "provider.go-access" ||
    error.status === 401 ||
    error.status === 403
  ) {
    return "The model provider rejected the credentials. Check the provider's sign-in or API key in OpenCode.";
  }
  if (LIMIT_TYPES.has(error.type) || error.status === 429) {
    return "The model provider's usage or rate limit was reached. Try again later.";
  }
  if (error.type === "provider.no-route") {
    return "The selected model is not available. Choose another model.";
  }
  if (error.type === "aborted") return "OpenCode stopped the generation.";
  if (error.status !== undefined) {
    return `The model provider failed the request (HTTP ${error.status}).`;
  }
  return "OpenCode could not generate the text.";
};

const attempt = Effect.fn("Opencode2TextGeneration.attempt")(function* (
  connection: OpenCode2Server.OpenCode2Connection,
  input: TextGenerationOperations.Request<Schema.Top>,
  deadline: number,
  waitForDiscovery: boolean,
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
  let catalogChanged: Deferred.Deferred<void> | undefined;
  let sessionId: string | undefined;
  let stepStarted = false;
  const texts = new Map<string, string>();
  // Subscribed first: the stream is volatile, and the reply arrives on it.
  const events = yield* connection.events;
  yield* events.pipe(
    Stream.runForEach((event) => {
      // Any directory counts: paths need not match input.cwd verbatim (Windows), and a
      // needless retry only fails fast again.
      if (event.type === "model.updated") {
        return catalogChanged ? Deferred.succeed(catalogChanged, undefined) : Effect.void;
      }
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
        case "session.step.started":
          stepStarted = true;
          return Effect.void;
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
        case "session.execution.failed": {
          const { error } = event.data;
          const modelUnavailable =
            error.type === "provider.no-route" &&
            error.status === undefined &&
            error.message === `Model unavailable: ${parsed.providerID}/${parsed.modelID}`;
          return Deferred.succeed(outcome, {
            _tag: "failed",
            detail: modelUnavailable
              ? "The selected model is not available in OpenCode yet. Try again or choose another model."
              : failedExecutionDetail(error),
            retry: waitForDiscovery && !stepStarted && modelUnavailable && texts.size === 0,
            cause: error,
          });
        }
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
    const images: Array<{ uri: string; name: string }> = [];
    // As in the adapter: an external server may not share T3's attachment directory, and
    // OpenCode rejects the whole prompt if an attached file is missing.
    for (const attachment of connection.external ? [] : (input.attachments ?? [])) {
      if (!isProviderNativeImageAttachment(attachment)) continue;
      const path = resolveAttachmentPath(attachment);
      if (path === null) continue;
      const exists = yield* fileSystem.exists(path).pipe(Effect.orElseSucceed(() => false));
      if (exists) images.push({ uri: NodeURL.pathToFileURL(path).href, name: attachment.name });
    }
    // Discovery may finish before the prompt is rejected. Bound the wait from the prompt,
    // not from a later failure, and never replay on a timer alone.
    if (waitForDiscovery) catalogChanged = yield* Deferred.make<void>();
    const discovery = catalogChanged
      ? yield* Deferred.await(catalogChanged).pipe(
          Effect.timeoutOption("3 seconds"),
          Effect.forkScoped,
        )
      : undefined;
    yield* client.session.prompt({
      sessionID: session.id,
      text: input.prompt,
      ...(images.length === 0 ? {} : { files: images }),
    });
    const result = yield* Deferred.await(outcome);
    if (result._tag === "failed" && result.retry && discovery !== undefined) {
      return { ...result, retry: Option.isSome(yield* Fiber.join(discovery)) };
    }
    return result;
  });
  return yield* generate.pipe(
    Effect.timeoutOrElse({
      duration: Math.max(0, deadline - (yield* Clock.currentTimeMillis)),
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
}, Effect.scoped);

const runOnServer = Effect.fn("Opencode2TextGeneration.runOnServer")(function* (
  connection: OpenCode2Server.OpenCode2Connection,
  input: TextGenerationOperations.Request<Schema.Top>,
) {
  const deadline = (yield* Clock.currentTimeMillis) + GENERATION_TIMEOUT_MS;
  const first = yield* attempt(connection, input, deadline, !connection.external);
  const result =
    first._tag === "failed" && first.retry
      ? yield* attempt(connection, input, deadline, false)
      : first;
  if (result._tag === "failed") {
    return yield* new TextGenerationError({
      operation: input.operation,
      detail: result.detail,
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
});

export const make = Effect.fn("OpenCode2TextGeneration.make")(function* () {
  const server = yield* OpenCode2Server.OpenCode2Server;
  const host = yield* ProviderHost.ProviderHost;
  const fileSystem = yield* FileSystem.FileSystem;
  const run: TextGenerationOperations.Runner = (input) =>
    server
      .withConnection((connection) => runOnServer(connection, input))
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
