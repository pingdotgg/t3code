import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { DesktopPortForward } from "@t3tools/contracts/ipc";
import * as NetService from "@t3tools/shared/Net";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Scope from "effect/Scope";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ElectronWindow from "../electron/ElectronWindow.ts";

export class LoopbackTunnelRouteError extends Schema.TaggedError<LoopbackTunnelRouteError>()(
  "LoopbackTunnelRouteError",
  {
    environmentId: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to route preview traffic for environment "${this.environmentId}".`;
  }
}

export class LoopbackTunnelForwardError extends Schema.TaggedError<LoopbackTunnelForwardError>()(
  "LoopbackTunnelForwardError",
  {
    environmentId: Schema.String,
    port: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to forward port ${this.port} of environment "${this.environmentId}".`;
  }
}

export class LoopbackTunnelUnavailableError extends Schema.TaggedError<LoopbackTunnelUnavailableError>()(
  "LoopbackTunnelUnavailableError",
  {
    environmentId: Schema.String,
  },
) {
  override get message(): string {
    return `Environment "${this.environmentId}" can't be reached through the tunnel right now.`;
  }
}

export class LoopbackTunnelSameMachineError extends Schema.TaggedError<LoopbackTunnelSameMachineError>()(
  "LoopbackTunnelSameMachineError",
  {
    environmentId: Schema.String,
    port: Schema.Number,
  },
) {
  override get message(): string {
    return `This environment runs on this computer, so localhost:${this.port} already reaches it.`;
  }
}

type ForwardListener = (forwards: ReadonlyArray<DesktopPortForward>) => Effect.Effect<void>;

export class LoopbackTunnel extends Context.Service<
  LoopbackTunnel,
  {
    /** Sends a preview session's loopback traffic to its environment, or back to this machine. */
    readonly route: (input: {
      readonly environmentId: string;
      readonly session: Electron.Session;
      readonly tunnelled: boolean;
    }) => Effect.Effect<void, LoopbackTunnelRouteError>;
    readonly resolveAccess: (input: {
      readonly requestId: string;
      readonly url: string | null;
    }) => Effect.Effect<void>;
    /** Listens on this machine's loopback, on the same port when it is free. */
    readonly forward: (input: {
      readonly environmentId: EnvironmentId;
      readonly remotePort: number;
    }) => Effect.Effect<
      DesktopPortForward,
      LoopbackTunnelForwardError | LoopbackTunnelSameMachineError | LoopbackTunnelUnavailableError
    >;
    readonly stopForward: (input: {
      readonly environmentId: EnvironmentId;
      readonly remotePort: number;
    }) => Effect.Effect<void>;
    readonly forwards: Effect.Effect<ReadonlyArray<DesktopPortForward>>;
    /** Whether the environment's loopback is this machine's, so forwarding would only loop. */
    readonly sharesLoopback: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<boolean, LoopbackTunnelUnavailableError>;
    readonly subscribeForwards: (
      listener: ForwardListener,
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("@t3tools/desktop/preview/LoopbackTunnel") {}

const make = Effect.gen(function* () {
  const services = yield* Effect.context<
    | ElectronWindow.ElectronWindow
    | FileSystem.FileSystem
    | ChildProcessSpawner.ChildProcessSpawner
    | SecureRandom.SecureRandom
    | NetService.NetService
    | Scope.Scope
  >();
  const scope = yield* Effect.scope;
  const listeners = new Set<ForwardListener>();
  let loaded: LoopbackTunnel["Service"] | undefined;
  let requested = false;

  // Keep NodeSocket, NodeSocketServer, and ws out of startup until a remote preview or port forward runs.
  // Untraced wrappers below: the runtime traces its own operations.
  const cachedRuntime = yield* Effect.cached(
    Effect.promise(() => import("./LoopbackTunnelRuntime.ts")).pipe(
      Effect.flatMap((mod) => mod.makeLoopbackTunnelRuntime),
      Effect.provide(services),
      Effect.tap((runtime) =>
        Effect.gen(function* () {
          loaded = runtime;
          yield* runtime
            .subscribeForwards((forwards) =>
              Effect.forEach(
                [...listeners],
                (listener) => listener(forwards).pipe(Effect.ignoreCause),
                {
                  concurrency: "unbounded",
                  discard: true,
                },
              ),
            )
            .pipe(Scope.provide(scope));
        }),
      ),
    ),
  );

  const loadRuntime = Effect.suspend(() => {
    requested = true;
    return cachedRuntime;
  });

  return LoopbackTunnel.of({
    // Every local preview asks for this; with no tunnel ever requested there is nothing to undo.
    route: Effect.fnUntraced(function* (input) {
      if (!input.tunnelled && !requested) return;
      yield* (yield* loadRuntime).route(input);
    }),
    resolveAccess: Effect.fnUntraced(function* (input) {
      if (loaded) yield* loaded.resolveAccess(input);
    }),
    forward: Effect.fnUntraced(function* (input) {
      return yield* (yield* loadRuntime).forward(input);
    }),
    stopForward: Effect.fnUntraced(function* (input) {
      if (loaded) yield* loaded.stopForward(input);
    }),
    forwards: Effect.suspend(() => (loaded ? loaded.forwards : Effect.succeed([]))),
    sharesLoopback: Effect.fnUntraced(function* (environmentId) {
      return yield* (yield* loadRuntime).sharesLoopback(environmentId);
    }),
    subscribeForwards: Effect.fnUntraced(function* (listener) {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          listeners.add(listener);
        }),
        () =>
          Effect.sync(() => {
            listeners.delete(listener);
          }),
      ).pipe(Effect.asVoid);
    }),
  });
});

export const layer = Layer.effect(LoopbackTunnel, make);
