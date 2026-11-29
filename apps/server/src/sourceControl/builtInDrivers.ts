import type { SourceControlProviderKind } from "@t3tools/contracts";
import type {
  SourceControlDriver,
  SourceControlDriverInstance,
} from "@t3tools/source-control-core/server/driver";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Scope from "effect/Scope";

import * as ServerSourceControlHost from "./ServerSourceControlHost.ts";
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

export class SourceControlDrivers extends Context.Service<
  SourceControlDrivers,
  {
    readonly kinds: ReadonlyArray<SourceControlProviderKind>;
    readonly get: (
      kind: SourceControlProviderKind,
    ) => Effect.Effect<SourceControlDriverInstance | null>;
    readonly loaded: () => ReadonlyArray<SourceControlDriverInstance>;
  }
>()("t3/sourceControl/builtInDrivers/SourceControlDrivers") {}

const loaders: Readonly<Record<string, () => Promise<{ readonly driver: SourceControlDriver }>>> = {
  github: () => import("@t3tools/source-control-github/server/driver"),
  "cursor-origin": () => import("@t3tools/source-control-cursor-origin/server/driver"),
  gitlab: () => import("@t3tools/source-control-gitlab/server/driver"),
  gitcafe: () => import("@t3tools/source-control-gitcafe/server/driver"),
  "tanstack-source": () => import("@t3tools/source-control-tanstack-source/server/driver"),
  forgejo: () => import("@t3tools/source-control-forgejo/server/driver"),
  bitbucket: () => import("@t3tools/source-control-bitbucket/server/driver"),
  "azure-devops": () => import("@t3tools/source-control-azure-devops/server/driver"),
};

/** @public */
export const make = Effect.gen(function* () {
  const flags = yield* FeatureFlags.FeatureFlags;
  const serverScope = yield* Effect.scope;
  const kinds = sourceControlDefinitions.definitions
    .map((definition) => definition.kind)
    .filter((kind) => kind !== "tanstack-source" || flags.tanstackSource);
  const loaded = new Map<SourceControlProviderKind, SourceControlDriverInstance>();
  const pending = yield* Ref.make(
    new Map<SourceControlProviderKind, Deferred.Deferred<SourceControlDriverInstance>>(),
  );

  const build = Effect.fn("SourceControlDrivers.build")(function* (
    kind: SourceControlProviderKind,
  ) {
    const attemptScope = yield* Scope.fork(serverScope);
    return yield* Effect.gen(function* () {
      const { driver } = yield* Effect.promise(loaders[kind]!);
      return yield* driver.make.pipe(Effect.provideService(Scope.Scope, attemptScope));
    }).pipe(
      Effect.onExit((exit) =>
        Exit.isFailure(exit) ? Scope.close(attemptScope, exit) : Effect.void,
      ),
    );
  });
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof build>>>();

  const get = (kind: SourceControlProviderKind) =>
    Effect.suspend(() => {
      if (!kinds.includes(kind)) return Effect.succeed(null);
      return Ref.modify(pending, (current) => {
        const instance = loaded.get(kind);
        if (instance !== undefined)
          return [Effect.succeed(Effect.succeed(instance)), current] as const;
        const existing = current.get(kind);
        if (existing !== undefined)
          return [Effect.succeed(Deferred.await(existing)), current] as const;
        const result = Deferred.makeUnsafe<SourceControlDriverInstance>();
        const next = new Map(current).set(kind, result);
        const run = build(kind).pipe(
          Effect.provideContext(services),
          Effect.onExit((exit) =>
            Effect.uninterruptible(
              Ref.update(pending, (state) => {
                if (Exit.isSuccess(exit)) loaded.set(kind, exit.value);
                const next = new Map(state);
                next.delete(kind);
                return next;
              }).pipe(Effect.andThen(Deferred.done(result, exit))),
            ),
          ),
          // Initialization belongs to the server even if its first request is cancelled.
          Effect.interruptible,
          Effect.forkIn(serverScope),
          Effect.as(Deferred.await(result)),
        );
        return [run, next] as const;
      }).pipe(Effect.flatten, Effect.uninterruptible, Effect.flatten);
    });

  return SourceControlDrivers.of({
    kinds,
    get,
    loaded: () => kinds.flatMap((kind) => loaded.get(kind) ?? []),
  });
});

export const layer = Layer.effect(SourceControlDrivers, make).pipe(
  Layer.provideMerge(ServerSourceControlHost.layer),
  Layer.provideMerge(SourceControlRateLimit.layer),
);
