import type { ServerLifecycleStreamEvent } from "@t3tools/contracts/server";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import { ServerConfig } from "./config.ts";

type LifecycleEventInput =
  | Omit<Extract<ServerLifecycleStreamEvent, { type: "welcome" }>, "sequence">
  | Omit<Extract<ServerLifecycleStreamEvent, { type: "ready" }>, "sequence">
  | Omit<Extract<ServerLifecycleStreamEvent, { type: "legacyThreadMigration" }>, "sequence">;

interface SnapshotState {
  readonly sequence: number;
  readonly events: ReadonlyArray<ServerLifecycleStreamEvent>;
}

export class ServerLifecycleEvents extends Context.Service<
  ServerLifecycleEvents,
  {
    readonly publish: (event: LifecycleEventInput) => Effect.Effect<ServerLifecycleStreamEvent>;
    readonly snapshot: Effect.Effect<SnapshotState>;
    readonly stream: Stream.Stream<ServerLifecycleStreamEvent>;
    readonly awaitProviderStartup: Effect.Effect<void>;
    readonly initialShellSent: Effect.Effect<void>;
  }
>()("t3/serverLifecycleEvents") {}

const make = Effect.gen(function* () {
  const pubsub = yield* PubSub.unbounded<ServerLifecycleStreamEvent>();
  const config = yield* ServerConfig;
  const ready = yield* Deferred.make<void>();
  const shell = yield* Deferred.make<void>();
  // CLI discovery competes with the desktop connection and initial thread list.
  // A headless or disconnected desktop must still discover providers.
  const awaitProviderStartup = yield* Effect.cached(
    config.mode === "desktop" && config.desktopBootstrapToken !== undefined
      ? Deferred.await(ready).pipe(
          Effect.andThen(Deferred.await(shell).pipe(Effect.timeoutOption("2 seconds"))),
          Effect.asVoid,
        )
      : Deferred.await(ready),
  );
  const state = yield* Ref.make<SnapshotState>({
    sequence: 0,
    events: [],
  });

  return {
    publish: (event) =>
      Ref.modify(state, (current) => {
        const nextSequence = current.sequence + 1;
        const nextEvent = {
          ...event,
          sequence: nextSequence,
        } satisfies ServerLifecycleStreamEvent;
        const nextEvents = [
          nextEvent,
          ...current.events.filter((entry) => entry.type !== nextEvent.type),
        ];
        return [nextEvent, { sequence: nextSequence, events: nextEvents }] as const;
      }).pipe(
        Effect.tap((event) => PubSub.publish(pubsub, event)),
        Effect.tap((event) =>
          event.type === "ready" ? Deferred.succeed(ready, undefined) : Effect.void,
        ),
      ),
    snapshot: Ref.get(state),
    awaitProviderStartup,
    initialShellSent: Deferred.succeed(shell, undefined).pipe(Effect.asVoid),
    get stream() {
      return Stream.fromPubSub(pubsub);
    },
  } satisfies ServerLifecycleEvents["Service"];
});

export const layer = Layer.effect(ServerLifecycleEvents, make);
