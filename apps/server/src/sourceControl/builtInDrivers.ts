import type { SourceControlProviderKind } from "@t3tools/contracts";
import * as AzureDevOps from "@t3tools/source-control-azure-devops/server/plugin";
import * as Bitbucket from "@t3tools/source-control-bitbucket/server/plugin";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import type { SourceControlPlugin } from "@t3tools/source-control-core/server/plugin";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as CursorOrigin from "@t3tools/source-control-cursor-origin/server/plugin";
import * as Forgejo from "@t3tools/source-control-forgejo/server/plugin";
import * as GitCafe from "@t3tools/source-control-gitcafe/server/plugin";
import * as GitHub from "@t3tools/source-control-github/server/plugin";
import * as GitLab from "@t3tools/source-control-gitlab/server/plugin";
import * as TanStackSource from "@t3tools/source-control-tanstack-source/server/plugin";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import { ServerConfig } from "../config.ts";
import { readInstalledPlugins } from "./installedPlugins.ts";
import * as ServerSourceControlHost from "./ServerSourceControlHost.ts";
import { useInstalledSourceControlDefinitions } from "./sourceControlDefinitions.ts";

/** Every host's driver, built on first use. Everything that reads a host reads it here. */
export class SourceControlDrivers extends Context.Service<
  SourceControlDrivers,
  {
    /** In the shared registry's order, which is the order hosts are listed and probed in. */
    readonly kinds: ReadonlyArray<SourceControlProviderKind>;
    /** Null for a kind this server has no driver for. */
    readonly get: (
      kind: SourceControlProviderKind,
    ) => Effect.Effect<SourceControlDriverInstance | null>;
    /** The instances built so far, in `kinds` order. */
    readonly loaded: () => ReadonlyArray<SourceControlDriverInstance>;
  }
>()("t3/sourceControl/builtInDrivers/SourceControlDrivers") {}

/** @public */
export function fromInstances(
  instances: ReadonlyArray<SourceControlDriverInstance>,
): SourceControlDrivers["Service"] {
  const byKind = new Map(instances.map((instance) => [instance.sourceControl.kind, instance]));
  return {
    kinds: [...byKind.keys()],
    get: (kind) => Effect.succeed(byKind.get(kind) ?? null),
    loaded: () => instances,
  };
}

/** In the shared registry's order. */
const BUILT_IN_PLUGINS: ReadonlyArray<SourceControlPlugin> = [
  GitHub.plugin,
  CursorOrigin.plugin,
  GitLab.plugin,
  GitCafe.plugin,
  TanStackSource.plugin,
  Forgejo.plugin,
  Bitbucket.plugin,
  AzureDevOps.plugin,
];

/** Hosts offered only while their feature flag is on. */
const FLAGGED_PLUGINS: Readonly<Record<string, "tanstackSource">> = {
  "tanstack-source": "tanstackSource",
};

export const makeFromPlugins = Effect.fnUntraced(function* (
  plugins: ReadonlyArray<SourceControlPlugin>,
) {
  const drivers = new Map(plugins.map((plugin) => [plugin.definition.kind, plugin]));
  if (drivers.size !== plugins.length) {
    return yield* Effect.die(new Error("Duplicate source control driver kind."));
  }
  const serverScope = yield* Effect.scope;
  const loaded = new Map<SourceControlProviderKind, SourceControlDriverInstance>();

  const build = Effect.fn("SourceControlDrivers.build")(function* (plugin: SourceControlPlugin) {
    const kind = plugin.definition.kind;
    const driver = yield* Effect.promise(() => plugin.loadDriver());
    if (driver.kind !== kind) {
      return yield* Effect.die(
        new Error(`Expected source control driver ${kind}, got ${driver.kind}.`),
      );
    }
    // A driver's state lives as long as the server, but an abandoned build leaves nothing behind.
    const scope = yield* Scope.fork(serverScope);
    const instance = yield* driver.make.pipe(
      Scope.provide(scope),
      Effect.onError((cause) => Scope.close(scope, Exit.failCause(cause))),
    );
    loaded.set(kind, instance);
    return instance;
  });
  const builds = yield* Cache.makeWith(build, {
    capacity: Number.POSITIVE_INFINITY,
    // A failed import or build is retried by the next request instead of lasting until restart.
    timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
  });

  const kinds = [...drivers.keys()];

  return SourceControlDrivers.of({
    kinds,
    get: Effect.fn("SourceControlDrivers.get")(function* (kind) {
      const driver = drivers.get(kind);
      return driver === undefined ? null : yield* Cache.get(builds, driver);
    }),
    loaded: () => kinds.flatMap((kind) => loaded.get(kind) ?? []),
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const flags = yield* FeatureFlags.FeatureFlags;
  const builtIns = BUILT_IN_PLUGINS.filter(({ definition: { kind } }) => {
    const flag = FLAGGED_PLUGINS[kind];
    return flag === undefined || flags[flag];
  });
  const { baseDir } = yield* ServerConfig;
  const installed = yield* readInstalledPlugins(baseDir);
  useInstalledSourceControlDefinitions(installed.map(({ definition }) => definition));
  return yield* makeFromPlugins([...builtIns, ...installed]);
});

export const layer = Layer.effect(SourceControlDrivers, make).pipe(
  Layer.provideMerge(ServerSourceControlHost.layer),
  Layer.provideMerge(SourceControlRateLimit.layer),
);
