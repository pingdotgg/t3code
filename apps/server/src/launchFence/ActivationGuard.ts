import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";

import * as ServerConfig from "../config.ts";
import * as RestartGuard from "../dispatchPair/RestartGuard.ts";
import { readServiceEnvironment } from "../serviceLauncher.ts";
import { isServerOwnershipHeld } from "../serverOwnership.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import * as LaunchFence from "./LaunchFence.ts";

const refusalDetails = {
  open: "No launch fence is held. Take the fence with dp fence and retry.",
  stale: "The launch fence has expired. Renew the fence with dp fence and retry.",
  unreadable: "The launch fence cannot be read. Check the fence with dp fence and retry.",
  "protected-work": "The running RuCode server still owes work or could not check that work.",
  "server-not-ready": "The running RuCode server reports that it is not ready for an update.",
  "status-unavailable": "Could not verify launch fence status with the running RuCode server.",
} as const;

export class ActivationRefusedError extends Schema.TaggedError<ActivationRefusedError>()(
  "ActivationRefusedError",
  {
    reason: Schema.Literals([
      "open",
      "stale",
      "unreadable",
      "protected-work",
      "server-not-ready",
      "status-unavailable",
    ]),
  },
) {
  override get message(): string {
    return `RuCode refused service activation. ${refusalDetails[this.reason]}`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export const ActivationGuard = Context.Reference<{
  readonly check: Effect.Effect<void, ActivationRefusedError>;
}>("t3/launchFence/ActivationGuard", { defaultValue: () => ({ check: Effect.void }) });

const ActivationHome = Context.Reference<string | undefined>("t3/launchFence/ActivationHome", {
  defaultValue: () => undefined,
});

export const checkForHome = Effect.fn("ActivationGuard.checkForHome")(function* (baseDir: string) {
  return yield* (yield* ActivationGuard).check.pipe(Effect.provideService(ActivationHome, baseDir));
});

const checkFence = LaunchFence.requireValidClosedFence.pipe(
  Effect.mapError((refusal) => new ActivationRefusedError({ reason: refusal.cause })),
  Effect.asVoid,
);

export const layerInProcess = Layer.effect(
  ActivationGuard,
  Effect.gen(function* () {
    const fence = yield* LaunchFence.LaunchFence;
    const restartGuard = yield* RestartGuard.RestartGuard;
    return {
      check: !fence.enforced
        ? Effect.void
        : Effect.gen(function* () {
            yield* checkFence.pipe(Effect.provideService(LaunchFence.LaunchFence, fence));
            if (!RestartGuard.isQuiet(yield* restartGuard.protectedWork)) {
              return yield* new ActivationRefusedError({ reason: "protected-work" });
            }
          }),
    };
  }),
);

export const layerCli = <E, R>(
  readStatus: (
    baseDir: string,
    origin: string,
  ) => Effect.Effect<{ readonly okToUpdate: boolean }, E, R>,
) =>
  Layer.effect(
    ActivationGuard,
    Effect.gen(function* () {
      const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | R>();
      const inherited = yield* HostProcess.Environment;
      const check = Effect.gen(function* () {
        const baseDir = yield* ActivationHome;
        if (baseDir === undefined) {
          return yield* new ActivationRefusedError({ reason: "status-unavailable" });
        }
        const environment = yield* Effect.tryPromise({
          try: () => readServiceEnvironment(baseDir, inherited),
          catch: () => new ActivationRefusedError({ reason: "unreadable" }),
        });
        const location = yield* LaunchFence.resolveLocation.pipe(
          Effect.provideService(HostProcess.Environment, environment),
          Effect.catchDefect(() =>
            Effect.fail(new ActivationRefusedError({ reason: "unreadable" })),
          ),
        );
        if (!location.enforced) return;

        const fence = yield* LaunchFence.make(location);
        yield* checkFence.pipe(Effect.provideService(LaunchFence.LaunchFence, fence));
        const { serverRuntimeStatePath } = yield* ServerConfig.deriveServerPaths(
          baseDir,
          undefined,
        );
        const running = yield* readLiveServerRuntimeState(serverRuntimeStatePath);
        if (Option.isNone(running)) {
          if (isServerOwnershipHeld(serverRuntimeStatePath)) {
            return yield* new ActivationRefusedError({ reason: "status-unavailable" });
          }
          return;
        }
        const unavailable = new ActivationRefusedError({ reason: "status-unavailable" });
        const status = yield* readStatus(baseDir, running.value.origin).pipe(
          Effect.timeout("5 seconds"),
          Effect.mapError(() => unavailable),
          Effect.catchDefect(() => Effect.fail(unavailable)),
        );
        if (status.okToUpdate !== true) {
          return yield* new ActivationRefusedError({ reason: "server-not-ready" });
        }
      }).pipe(Effect.provide(services));
      return { check };
    }),
  );
