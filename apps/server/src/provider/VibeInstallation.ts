import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CommandResolutionCache, resolveCommandPath } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export class VibeInstallationError extends Schema.TaggedError<
  VibeInstallationError,
  { readonly brand: unique symbol }
>()("VibeInstallationError", {
  operation: Schema.String,
  detail: Schema.String,
  cause: Schema.optionalKey(Schema.Defect()),
}) {
  override get message() {
    return this.detail;
  }
}
const isVibeInstallationError = Schema.is(VibeInstallationError);

export class VibeInstallation extends Context.Service<
  VibeInstallation,
  {
    readonly start: Effect.Effect<ProviderInstallState, VibeInstallationError>;
    readonly cancel: (operationId: string) => Effect.Effect<ProviderInstallState>;
    readonly changes: Stream.Stream<ProviderInstallState>;
  }
>()("t3/provider/VibeInstallation") {}

const initialState: ProviderInstallState = {
  driver: ProviderDriverKind.make("vibe"),
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

const make = Effect.gen(function* () {
  const random = yield* SecureRandom.SecureRandom;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const commandContext = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  const home = yield* HostProcess.HomeDirectory;
  const scope = yield* Effect.scope;
  const gate = yield* Semaphore.make(1);
  const state = yield* SubscriptionRef.make(initialState);
  let running: Fiber.Fiber<void> | undefined;

  const install = Effect.fn("VibeInstallation.install")(function* (uvPath: string) {
    const code = yield* spawner
      .exitCode(
        ChildProcess.make(
          uvPath,
          ["--no-progress", "tool", "install", "--python", "3.14", "mistral-vibe"],
          {
            cwd: home,
            stdin: "ignore",
            stdout: "ignore",
            stderr: "ignore",
            forceKillAfter: "2 seconds",
          },
        ),
      )
      .pipe(Effect.timeout("5 minutes"));
    if (code !== 0) {
      return yield* new VibeInstallationError({
        operation: "install",
        detail:
          "uv could not install Vibe. Run uv tool install --python 3.14 mistral-vibe in a terminal to see the error.",
      });
    }
    // The pre-install lookup can cache a miss for a binary uv just added to PATH.
    (yield* CommandResolutionCache).clear();
    if ((yield* resolveCommandPath("vibe-app-server")) === null) {
      return yield* new VibeInstallationError({
        operation: "install",
        detail:
          "Vibe was installed, but this server could not find vibe-app-server. Add the directory from uv tool dir --bin to PATH and restart the server, or set Vibe’s binary path.",
      });
    }
  });

  const start = Effect.gen(function* () {
    const current = yield* SubscriptionRef.get(state);
    if (running) return current;
    const operationId = yield* random.uuidV4();
    if ((yield* resolveCommandPath("vibe-app-server")) !== null) {
      return yield* SubscriptionRef.updateAndGet(state, () => ({
        ...initialState,
        operationId: current.phase === "succeeded" ? current.operationId : operationId,
        phase: "succeeded" as const,
        message: "Vibe is already installed.",
      }));
    }
    const uvPath = yield* resolveCommandPath("uv");
    if (uvPath === null) {
      return yield* new VibeInstallationError({
        operation: "install",
        detail: "Install uv on this server, then try installing Vibe again.",
      });
    }
    const next: ProviderInstallState = {
      ...initialState,
      operationId,
      phase: "downloading",
      message: "Installing Vibe with uv.",
    };
    yield* SubscriptionRef.set(state, next);
    running = yield* install(uvPath).pipe(
      Effect.onExit((exit) => {
        if (Exit.isSuccess(exit)) {
          return SubscriptionRef.set(state, { ...next, phase: "succeeded", message: null });
        }
        const error = Cause.findErrorOption(exit.cause);
        const cancelled = Cause.hasInterruptsOnly(exit.cause);
        return SubscriptionRef.set(state, {
          ...next,
          phase: cancelled ? "cancelled" : "failed",
          message: cancelled
            ? "Vibe installation cancelled."
            : error._tag === "Some" && isVibeInstallationError(error.value)
              ? error.value.detail
              : "Could not install Vibe. Try uv tool install --python 3.14 mistral-vibe in a terminal.",
        });
      }),
      Effect.ignoreCause,
      Effect.ensuring(
        Effect.sync(() => {
          running = undefined;
        }),
      ),
      Effect.interruptible,
      Effect.forkIn(scope),
    );
    return next;
  }).pipe(gate.withPermit, Effect.uninterruptible, Effect.provide(commandContext));

  const cancel = Effect.fn("VibeInstallation.cancel")(function* (operationId: string) {
    const current = yield* SubscriptionRef.get(state);
    if (current.operationId === operationId && running) yield* Fiber.interrupt(running);
    return yield* SubscriptionRef.get(state);
  }, gate.withPermit);

  return VibeInstallation.of({ start, cancel, changes: SubscriptionRef.changes(state) });
});

export const layer = Layer.effect(VibeInstallation, make);
