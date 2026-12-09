import { PluginInstallRecord } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { pluginsRootDir } from "../paths.ts";
import { watchPluginDirectory } from "../registry.ts";

export class PluginEnablementError extends Schema.TaggedError<
  PluginEnablementError,
  { readonly brand: unique symbol }
>()("PluginEnablementError", { reason: Schema.String }) {
  override get message() {
    return this.reason;
  }
}

const EnablementCommand = Schema.Struct({ pluginId: Schema.String, enabled: Schema.Boolean });
const Command = Schema.Union([
  EnablementCommand,
  Schema.Struct({ pluginId: Schema.String, uninstall: Schema.Literal(true) }),
]);
const Reply = Schema.Union([
  Schema.Struct({ ok: Schema.Literal(true), record: PluginInstallRecord }),
  Schema.Struct({ ok: Schema.Literal(true), dataDirPreserved: Schema.String }),
  Schema.Struct({ ok: Schema.Literal(false), reason: Schema.String }),
]);
const decodeCommand = Schema.decodeUnknownEffect(Schema.fromJsonString(Command));
const encodeCommand = Schema.encodeEffect(Schema.fromJsonString(Command));
const decodeReply = Schema.decodeUnknownEffect(Schema.fromJsonString(Reply));
const encodeReply = Schema.encodeEffect(Schema.fromJsonString(Reply));
const requestSuffix = ".request";
const requestDirectory = "enablement";
const replyFile = "reply.json";

const requestPluginCommand = Effect.fn("PluginHost.requestCommand")(function* (
  stateDir: string,
  command: typeof Command.Type,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const requests = path.join(pluginsRootDir(stateDir), requestDirectory);
  yield* fs.makeDirectory(requests, { mode: 0o700, recursive: true });
  const exchange = yield* fs.makeTempDirectoryScoped({ directory: requests, prefix: "command-" });
  const request = path.join(requests, path.basename(exchange) + requestSuffix);
  const staged = path.join(exchange, "staged.json");
  const replied = yield* Deferred.make<void>();

  yield* watchPluginDirectory(exchange, (name) =>
    name === replyFile ? Deferred.succeed(replied, undefined).pipe(Effect.asVoid) : Effect.void,
  );
  yield* Effect.addFinalizer(() => fs.remove(request, { force: true }).pipe(Effect.ignore));
  yield* fs.writeFileString(staged, yield* encodeCommand(command), { mode: 0o600 });
  yield* fs.rename(staged, request);
  yield* Deferred.await(replied).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(
          new PluginEnablementError({ reason: "Timed out waiting for the running Refresh host." }),
        ),
    }),
  );
  return yield* fs.readFileString(path.join(exchange, replyFile)).pipe(Effect.flatMap(decodeReply));
}, Effect.scoped);

export const requestEnablement = Effect.fn("PluginEnablement.request")(function* (
  stateDir: string,
  command: typeof EnablementCommand.Type,
) {
  const reply = yield* requestPluginCommand(stateDir, command);
  if (!reply.ok) return yield* new PluginEnablementError({ reason: reply.reason });
  if ("record" in reply) return reply.record;
  return yield* new PluginEnablementError({ reason: "Unexpected reply to plugin enablement." });
});

export const requestUninstall = Effect.fn("PluginHost.requestUninstall")(function* (
  stateDir: string,
  pluginId: string,
) {
  const reply = yield* requestPluginCommand(stateDir, { pluginId, uninstall: true });
  if (!reply.ok) return yield* new PluginEnablementError({ reason: reply.reason });
  if ("dataDirPreserved" in reply) {
    return { removed: true, dataDirPreserved: reply.dataDirPreserved } as const;
  }
  return yield* new PluginEnablementError({ reason: "Unexpected reply to plugin uninstall." });
});

type PluginCommandResult = { record: PluginInstallRecord } | { dataDirPreserved: string };

export const watchEnablementRequests = Effect.fn("PluginEnablement.watchRequests")(function* <
  R,
  E extends {
    readonly message: string;
  },
>(
  stateDir: string,
  apply: (command: typeof Command.Type) => Effect.Effect<PluginCommandResult, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Scope.Scope;
  const requests = path.join(pluginsRootDir(stateDir), requestDirectory);
  yield* fs.makeDirectory(requests, { mode: 0o700, recursive: true });
  const pending = yield* Queue.sliding<void>(1);
  const signal = Queue.offer(pending, undefined).pipe(Effect.asVoid);
  yield* watchPluginDirectory(requests, (name) =>
    name.endsWith(requestSuffix) ? signal : Effect.void,
  );

  const respond = Effect.fnUntraced(function* (request: string) {
    const exchange = path.join(requests, request.slice(0, -requestSuffix.length));
    const claimed = path.join(exchange, "claimed.json");
    yield* fs.rename(path.join(requests, request), claimed);
    const reply = yield* fs.readFileString(claimed).pipe(
      Effect.flatMap(decodeCommand),
      Effect.flatMap(apply),
      Effect.match({
        onSuccess: (result) => ({ ok: true, ...result }) satisfies typeof Reply.Type,
        onFailure: (error) => ({ ok: false, reason: error.message }) satisfies typeof Reply.Type,
      }),
    );
    const staged = path.join(exchange, "response.tmp");
    yield* fs.writeFileString(staged, yield* encodeReply(reply), { mode: 0o600 });
    yield* fs.rename(staged, path.join(exchange, replyFile));
  });
  const drain = fs.readDirectory(requests).pipe(
    Effect.flatMap((entries) =>
      Effect.forEach(
        entries.filter((entry) => entry.startsWith("command-") && entry.endsWith(requestSuffix)),
        (request) =>
          respond(request).pipe(
            Effect.catch((error) =>
              error._tag === "PlatformError" && error.reason._tag === "NotFound"
                ? Effect.void
                : Effect.logWarning("Failed to handle Refresh plugin command", { error }),
            ),
          ),
        { discard: true },
      ),
    ),
    Effect.catch((error) => Effect.logWarning("Failed to read Refresh plugin requests", { error })),
  );
  yield* signal;
  yield* Queue.take(pending).pipe(Effect.andThen(drain), Effect.forever, Effect.forkIn(scope));
});
