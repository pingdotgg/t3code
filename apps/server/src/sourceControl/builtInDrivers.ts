import type { SourceControlProviderKind } from "@t3tools/contracts";
import type {
  SourceControlDriver,
  SourceControlDriverInstance,
} from "@t3tools/source-control-core/server/driver";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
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
import { sourceControlDefinitions } from "./sourceControlDefinitions.ts";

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

type DriverImport = () => Promise<{ readonly driver: SourceControlDriver }>;

// Each driver is a large module graph, and most servers only ever talk to one host.
const DRIVERS: Readonly<Record<string, DriverImport>> = {
  github: () => import("@t3tools/source-control-github/server/driver"),
  "cursor-origin": () => import("@t3tools/source-control-cursor-origin/server/driver"),
  gitlab: () => import("@t3tools/source-control-gitlab/server/driver"),
  gitcafe: () => import("@t3tools/source-control-gitcafe/server/driver"),
  "tanstack-source": () => import("@t3tools/source-control-tanstack-source/server/driver"),
  forgejo: () => import("@t3tools/source-control-forgejo/server/driver"),
  bitbucket: () => import("@t3tools/source-control-bitbucket/server/driver"),
  "azure-devops": () => import("@t3tools/source-control-azure-devops/server/driver"),
};

/** Drivers offered only while their feature flag is on. */
const FLAGGED_DRIVERS: Readonly<Record<string, "tanstackSource">> = {
  "tanstack-source": "tanstackSource",
};

interface DriverRegistration {
  readonly kind: SourceControlProviderKind;
  readonly load: DriverImport;
}

export const makeFromRegistrations = Effect.fnUntraced(function* (
  registrations: ReadonlyArray<DriverRegistration>,
) {
  const drivers = new Map(registrations.map((entry) => [entry.kind, entry]));
  if (drivers.size !== registrations.length) {
    return yield* Effect.die(new Error("Duplicate source control driver kind."));
  }
  const serverScope = yield* Effect.scope;
  const loaded = new Map<SourceControlProviderKind, SourceControlDriverInstance>();

  const build = Effect.fn("SourceControlDrivers.build")(function* (
    kind: SourceControlProviderKind,
    load: DriverImport,
  ) {
    const { driver } = yield* Effect.promise(load);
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
  const builds = yield* Cache.makeWith(
    (driver: DriverRegistration) => build(driver.kind, driver.load),
    {
      capacity: Number.POSITIVE_INFINITY,
      // A failed import or build is retried by the next request instead of lasting until restart.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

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
  const registrations = sourceControlDefinitions.definitions.flatMap(({ kind }) => {
    const load = DRIVERS[kind];
    const flag = FLAGGED_DRIVERS[kind];
    return load === undefined || (flag !== undefined && !flags[flag]) ? [] : [{ kind, load }];
  });
  const { baseDir } = yield* ServerConfig;
  const installed = yield* readInstalledPlugins(baseDir);
  return yield* makeFromRegistrations([...registrations, ...installed]);
});

export const layer = Layer.effect(SourceControlDrivers, make).pipe(
  Layer.provideMerge(ServerSourceControlHost.layer),
  Layer.provideMerge(SourceControlRateLimit.layer),
);
