import {
  ComputerUseError,
  ComputerUseErrorReason,
  type ComputerUseOperation,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as Ndjson from "effect/encoding/Ndjson";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../config.ts";

const HELPER_NAME = "t3-computer-use";
const DEFAULT_TIMEOUT = Duration.seconds(20);
const MAX_DETAIL_CHARS = 500;
// SIGTERM first so a paste in flight can put the user's clipboard back before the helper exits.
const SHUTDOWN_GRACE = Duration.seconds(1);

export interface ComputerUseHelperRequest {
  readonly operation: ComputerUseOperation;
  readonly op: "status" | "resolve" | "snapshot" | "act" | "open";
  readonly params?: Record<string, unknown>;
  /** The app being driven, named in errors. */
  readonly app?: string;
  readonly timeout?: Duration.Input;
}

/** The macOS helper that reads and drives other apps; it runs under the desktop app's TCC grants. */
export class ComputerUseHelper extends Context.Service<
  ComputerUseHelper,
  {
    /** False off macOS, outside the desktop app, or when this build carries no helper. */
    readonly supported: boolean;
    readonly request: <A = unknown>(
      request: ComputerUseHelperRequest,
    ) => Effect.Effect<A, ComputerUseError>;
    /** Ends the helper, failing every request in flight as stopped. The next request restarts it. */
    readonly stop: Effect.Effect<void>;
  }
>()("t3/computerUse/ComputerUseHelper") {}

const HelperResponse = Schema.Union([
  Schema.Struct({ id: Schema.String, ok: Schema.Literal(true), result: Schema.Unknown }),
  Schema.Struct({
    id: Schema.String,
    ok: Schema.Literal(false),
    reason: Schema.String,
    detail: Schema.optional(Schema.String),
  }),
]);
type HelperResponse = typeof HelperResponse.Type;

const decodeResponse = Schema.decodeUnknownOption(HelperResponse);
const encodeRequest = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isReason = Schema.is(ComputerUseErrorReason);

interface Pending {
  readonly deferred: Deferred.Deferred<HelperResponse, ComputerUseError>;
  readonly operation: ComputerUseOperation;
  readonly app: string | undefined;
}

interface Running {
  readonly scope: Scope.Closeable;
  readonly handle: ChildProcessSpawner.ChildProcessHandle;
}

/** The packaged helper sits in the app's Resources; a checkout builds it under native/. */
const helperCandidates = (input: {
  readonly path: Path.Path;
  readonly executable: string;
  readonly architecture: string;
  readonly override: string | undefined;
  readonly sourceDirectory: string;
}) => {
  const { path } = input;
  if (input.override !== undefined && input.override !== "") return [input.override];
  return [
    path.join(path.dirname(input.executable), "..", "Resources", "computer-use", HELPER_NAME),
    ...["../../../../native", "../../../native"].map((relative) =>
      path.resolve(
        input.sourceDirectory,
        relative,
        "computer-use",
        "build",
        input.architecture,
        HELPER_NAME,
      ),
    ),
  ];
};

export const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const architecture = yield* HostProcess.Architecture;
  const executable = yield* HostProcess.ExecutablePath;
  const environment = yield* HostProcess.Environment;
  const override = environment.T3CODE_COMPUTER_USE_HELPER;

  // TCC grants follow the desktop app; elsewhere they would land on whatever launched the server.
  const eligible = platform === "darwin" && (config.mode === "desktop" || override !== undefined);
  const binary = eligible
    ? yield* Effect.findFirst(
        helperCandidates({
          path,
          executable,
          architecture,
          override,
          sourceDirectory: import.meta.dirname,
        }),
        (candidate) => fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false)),
      )
    : Option.none<string>();

  const running = yield* Ref.make<Option.Option<Running>>(Option.none());
  const pending = new Map<string, Pending>();
  const lifecycle = yield* Semaphore.make(1);
  const writes = yield* Semaphore.make(1);
  let sequence = 0;

  const failAll = (reason: ComputerUseErrorReason, detail?: string) =>
    Effect.forEach(
      [...pending.entries()],
      ([id, entry]) => {
        pending.delete(id);
        return Deferred.fail(
          entry.deferred,
          new ComputerUseError({
            operation: entry.operation,
            reason,
            ...(entry.app === undefined ? {} : { app: entry.app }),
            ...(detail === undefined ? {} : { detail }),
          }),
        );
      },
      { discard: true },
    );

  const shutdown = (reason: ComputerUseErrorReason, detail?: string) =>
    lifecycle.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.getAndSet(running, Option.none());
        if (Option.isSome(current)) yield* Scope.close(current.value.scope, Exit.void);
        yield* failAll(reason, detail);
      }),
    );

  const settle = (response: HelperResponse) =>
    Effect.suspend(() => {
      const entry = pending.get(response.id);
      if (entry === undefined) return Effect.void;
      pending.delete(response.id);
      return Deferred.succeed(entry.deferred, response);
    });

  const start = Effect.fn("ComputerUseHelper.start")(function* (
    path: string,
    operation: ComputerUseOperation,
  ) {
    const scope = yield* Scope.make();
    const handle = yield* Scope.provide(scope)(
      Effect.acquireRelease(
        spawner.spawn(
          ChildProcess.make(path, [], {
            stdin: { stream: "pipe", endOnDone: false },
            stdout: "pipe",
            stderr: "pipe",
          }),
        ),
        (child) =>
          child.kill({ killSignal: "SIGTERM", forceKillAfter: SHUTDOWN_GRACE }).pipe(Effect.ignore),
      ),
    ).pipe(
      Effect.tapError(() => Scope.close(scope, Exit.void)),
      Effect.mapError(
        (cause) =>
          new ComputerUseError({
            operation,
            reason: "failed",
            detail: `Could not start the computer use helper: ${String(cause)}`.slice(
              0,
              MAX_DETAIL_CHARS,
            ),
          }),
      ),
    );
    yield* handle.stdout.pipe(
      Stream.pipeThroughChannel(Ndjson.decode({ ignoreEmptyLines: true })),
      Stream.runForEach((value) =>
        Option.match(decodeResponse(value), { onNone: () => Effect.void, onSome: settle }),
      ),
      Effect.ignore,
      // The helper exiting on its own fails what it never answered; a stop already did.
      Effect.andThen(
        Ref.get(running).pipe(
          Effect.flatMap((current) =>
            Option.isSome(current) && current.value.handle === handle
              ? shutdown("failed", "The computer use helper exited.")
              : Effect.void,
          ),
        ),
      ),
      Effect.forkIn(scope),
    );
    yield* handle.stderr.pipe(Stream.runDrain, Effect.ignore, Effect.forkIn(scope));
    return { scope, handle } satisfies Running;
  });

  const ensureRunning = (operation: ComputerUseOperation) =>
    lifecycle.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* Ref.get(running);
        if (Option.isSome(current)) return current.value;
        if (Option.isNone(binary)) {
          return yield* new ComputerUseError({ operation, reason: "unsupported" });
        }
        const started = yield* start(binary.value, operation);
        yield* Ref.set(running, Option.some(started));
        return started;
      }),
    );

  const request = Effect.fn("ComputerUseHelper.request")(function* <A = unknown>(
    input: ComputerUseHelperRequest,
  ): Effect.fn.Return<A, ComputerUseError> {
    const { operation, app } = input;
    const helper = yield* ensureRunning(operation);
    const id = `cu-${++sequence}`;
    const deferred = yield* Deferred.make<HelperResponse, ComputerUseError>();
    pending.set(id, { deferred, operation, app });
    const line = yield* encodeRequest({ ...input.params, id, op: input.op }).pipe(
      Effect.mapError(
        () =>
          new ComputerUseError({
            operation,
            reason: "invalid_request",
            detail: "Unencodable input.",
          }),
      ),
    );
    const response = yield* writes
      .withPermits(1)(Stream.run(Stream.encodeText(Stream.make(`${line}\n`)), helper.handle.stdin))
      .pipe(
        Effect.mapError(
          () =>
            new ComputerUseError({
              operation,
              reason: "failed",
              detail: "The computer use helper is not accepting requests.",
            }),
        ),
        Effect.andThen(
          Deferred.await(deferred).pipe(Effect.timeoutOption(input.timeout ?? DEFAULT_TIMEOUT)),
        ),
        Effect.ensuring(Effect.sync(() => pending.delete(id))),
      );
    if (Option.isNone(response)) {
      // The helper answers in order, so one stuck request would hold every later one.
      yield* shutdown("timeout");
      return yield* new ComputerUseError({
        operation,
        reason: "timeout",
        ...(app === undefined ? {} : { app }),
      });
    }
    const answer = response.value;
    if (answer.ok) return answer.result as A;
    const detail = answer.detail?.slice(0, MAX_DETAIL_CHARS);
    return yield* new ComputerUseError({
      operation,
      reason: isReason(answer.reason) ? answer.reason : "failed",
      ...(app === undefined ? {} : { app }),
      ...(detail === undefined ? {} : { detail }),
    });
  });

  yield* Effect.addFinalizer(() => shutdown("stopped"));

  return ComputerUseHelper.of({
    supported: Option.isSome(binary),
    request,
    stop: shutdown("stopped"),
  });
});

export const layer = Layer.effect(ComputerUseHelper, make);
