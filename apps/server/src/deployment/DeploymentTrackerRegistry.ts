import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { SourceControlProviderKind } from "@t3tools/contracts";
import type { DeploymentTrackerApi } from "@t3tools/source-control-core/server/Deployments";

import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";

export class DeploymentTrackerRegistry extends Context.Service<
  DeploymentTrackerRegistry,
  {
    /** Null for a kind with no implementation, which the service reports as unsupported. */
    readonly get: (kind: SourceControlProviderKind) => DeploymentTrackerApi | null;
    readonly kinds: ReadonlyArray<SourceControlProviderKind>;
  }
>()("t3/deployment/DeploymentTrackerRegistry") {}

/** Exported for tests, which stand a registry up from readers they supply themselves. */
export function fromTrackers(
  trackers: ReadonlyArray<DeploymentTrackerApi>,
): DeploymentTrackerRegistry["Service"] {
  const byKind = new Map(trackers.map((tracker) => [tracker.kind, tracker]));
  return {
    get: (kind) => byKind.get(kind) ?? null,
    kinds: trackers.map((tracker) => tracker.kind),
  };
}

const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  return fromTrackers(drivers.flatMap(({ instance }) => instance.deployments ?? []));
});

export const layer = Layer.effect(DeploymentTrackerRegistry, make).pipe(
  Layer.provide(BuiltInDrivers.layer),
);
