import type { EnvironmentId as EnvironmentIdType } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as EnvironmentRegistry from "../connection/registry.ts";
import type * as EnvironmentSupervisor from "../connection/supervisor.ts";

export function runStreamInEnvironment<A, E, R>(
  environmentId: EnvironmentIdType,
  stream: Stream.Stream<A, E, R>,
): Stream.Stream<
  A,
  E | EnvironmentRegistry.EnvironmentNotRegisteredError,
  EnvironmentRegistry.EnvironmentRegistry | Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
> {
  return Stream.unwrap(
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.map((registry) => registry.runStream(environmentId, stream)),
    ),
  );
}

export function followStreamInEnvironment<A, E, R>(
  environmentId: EnvironmentIdType,
  stream: Stream.Stream<A, E, R>,
  options?: {
    readonly onRemoved?: Stream.Stream<
      A,
      E,
      Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
    >;
  },
): Stream.Stream<
  A,
  E,
  EnvironmentRegistry.EnvironmentRegistry | Exclude<R, EnvironmentSupervisor.EnvironmentSupervisor>
> {
  return Stream.unwrap(
    EnvironmentRegistry.EnvironmentRegistry.pipe(
      Effect.map((registry) => registry.followStream(environmentId, stream, options)),
    ),
  );
}

/** Emits each environment ID at the moment it leaves `registry.entries` (explicit removal). */
export function removedEnvironmentIds(
  registry: EnvironmentRegistry.EnvironmentRegistry["Service"],
): Stream.Stream<EnvironmentIdType> {
  return SubscriptionRef.changes(registry.entries).pipe(
    Stream.mapAccum(
      () => undefined as ReadonlySet<EnvironmentIdType> | undefined,
      (previous, entries) => {
        const current = new Set(entries.keys());
        const removed: Array<EnvironmentIdType> = [];
        if (previous !== undefined) {
          for (const id of previous) {
            if (!current.has(id)) removed.push(id);
          }
        }
        return [current, removed] as const;
      },
    ),
  );
}
