import type { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  SourceControlDriver,
  SourceControlDriverInstance,
} from "@t3tools/source-control-core/server/driver";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import {
  choosesLogin,
  HostCredentialSettings,
  readSourceControlHostSettings,
} from "@t3tools/source-control-core/shared/definition";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";

import * as GitRemoteEnvironment from "../vcs/GitRemoteEnvironment.ts";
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

type DriverImport = () => Promise<{ readonly driver: Pick<SourceControlDriver, "make"> }>;

// Each driver is a large module graph, and most servers only ever talk to one host.
const DRIVERS: Readonly<Record<string, DriverImport>> = {
  github: () => import("@t3tools/source-control-github/server/driver"),
  "cursor-origin": () => import("@t3tools/source-control-cursor-origin/server/driver"),
  gitlab: () => import("@t3tools/source-control-gitlab/server/driver"),
  gitcafe: () => import("@t3tools/source-control-gitcafe/server/driver"),
  "tanstack-source": () => import("@t3tools/source-control-tanstack-source/server/driver"),
  forgejo: () => import("@t3tools/source-control-forgejo/server/driver"),
  bitbucket: () => import("@t3tools/source-control-bitbucket/server/driver"),
  "bitbucket-data-center": () =>
    import("@t3tools/source-control-bitbucket-data-center/server/driver"),
  "azure-devops": () => import("@t3tools/source-control-azure-devops/server/driver"),
};

/** @public */
export const DriverLoaders = Context.Reference<Readonly<Record<string, DriverImport>>>(
  "t3/sourceControl/builtInDrivers/DriverLoaders",
  { defaultValue: () => DRIVERS },
);

/** @public */
export const make = Effect.gen(function* () {
  const driverLoaders = yield* DriverLoaders;
  const serverScope = yield* Effect.scope;
  const loaded = new Map<SourceControlProviderKind, SourceControlDriverInstance>();

  const build = Effect.fn("SourceControlDrivers.build")(function* (
    kind: SourceControlProviderKind,
    load: DriverImport,
  ) {
    const { driver } = yield* Effect.promise(load);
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
    (driver: { readonly kind: SourceControlProviderKind; readonly load: DriverImport }) =>
      build(driver.kind, driver.load),
    {
      capacity: Number.POSITIVE_INFINITY,
      // A failed import or build is retried by the next request instead of lasting until restart.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero),
    },
  );

  const drivers = new Map(
    sourceControlDefinitions.definitions.flatMap(({ kind }) => {
      const load = driverLoaders[kind];
      return load === undefined ? [] : [[kind, { kind, load }] as const];
    }),
  );
  const kinds = [...drivers.keys()];

  const get = Effect.fn("SourceControlDrivers.get")(function* (kind: SourceControlProviderKind) {
    const driver = drivers.get(kind);
    return driver === undefined ? null : yield* Cache.get(builds, driver);
  });

  const { settings } = yield* SourceControlHost.SourceControlHost;
  const { connect } = yield* GitRemoteEnvironment.GitRemoteEnvironment;
  yield* connect(
    Effect.fn("SourceControlDrivers.gitRemoteEnvironment")(
      function* (cwd, remoteUrl) {
        const { sourceControlHosts } = yield* settings.get;
        // Runs before every fetch and push: load no driver and start no Git without a choice.
        const kind = sourceControlDefinitions.definitions.find(
          (definition) =>
            definition.credentials?.accountRules === true &&
            Object.values(
              readSourceControlHostSettings(
                HostCredentialSettings,
                sourceControlHosts[definition.kind],
              ).hosts,
            ).some(choosesLogin),
        )?.kind;
        if (kind === undefined) return {};
        const url = yield* remoteUrl;
        if (url === null) return {};
        const driver = yield* get(kind);
        return yield* driver?.agentEnvironment?.(cwd, url) ?? Effect.succeed({});
      },
      Effect.orElseSucceed(() => ({})),
    ),
  );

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
