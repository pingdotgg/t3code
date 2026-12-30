import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  PingHuddle,
  PingHuddleEvent,
  PingHuddleJoinInput,
  PingHuddlesState,
} from "@t3tools/contracts/pingHuddle";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { isPingFeatureOn } from "../pingFeatures.ts";
import { subscribe, subscribeDynamicWithInput } from "../rpc/client.ts";
import {
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
  type AtomCommandScheduler,
} from "./runtime.ts";

const NO_HUDDLES: PingHuddlesState = { me: null, isUnsupported: false, huddles: [], rings: [] };

/**
 * STUN servers tell a client its own public address, and see nothing else. There is no TURN
 * server that would pass media on, so two people behind strict networks can't connect.
 */
export const HUDDLE_ICE_SERVERS = [
  { urls: ["stun:stun.l.google.com:19302", "stun:stun.cloudflare.com:3478"] },
];

export interface HuddleSubscription {
  readonly input: () => PingHuddleJoinInput;
  readonly onEvent: (event: PingHuddleEvent) => void;
  readonly onEnd: (error: unknown) => void;
}

/** Huddles per environment: who is in which, and being in one. */
export function createPingHuddleAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
  scheduler: AtomCommandScheduler,
  serverConfigValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) {
  const isOn = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => isPingFeatureOn(get(serverConfigValueAtom(environmentId)), "huddles")),
  );
  const subscription = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:team-relay:huddles",
    subscribe: (_input: Record<string, never>) =>
      // It fails while there is no relay to ask, and then is asked again, later each time.
      subscribe(
        WS_METHODS.teamRelayHuddles,
        {},
        { onExpectedFailure: () => Effect.void, retryExpectedFailureAfter: "1 second" },
      ),
  });
  const huddles = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): PingHuddlesState =>
      get(isOn(environmentId))
        ? Option.getOrElse(
            AsyncResult.value(get(subscription({ environmentId, input: {} }))),
            () => NO_HUDDLES,
          )
        : NO_HUDDLES,
    ),
  );
  const rings = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(huddles(environmentId)).rings).pipe(Atom.withEquality(Equal.equals)),
  );
  const huddleIn = Atom.family((key: string) => {
    const [environmentId, groupId] = JSON.parse(key) as [EnvironmentId, string];
    return Atom.make(
      (get): PingHuddle | null =>
        get(huddles(environmentId)).huddles.find((huddle) => huddle.groupId === groupId) ?? null,
    ).pipe(Atom.withEquality(Equal.equals));
  });

  const joins = new Map<string, HuddleSubscription>();
  const joined = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:team-relay:huddle-join",
    // Being subscribed is being in the huddle, so it ends at once.
    idleTtlMs: 0,
    subscribe: ({ sessionId }: { readonly sessionId: string }) => {
      const join = joins.get(sessionId);
      if (!join) return Stream.empty;
      return subscribeDynamicWithInput(
        WS_METHODS.teamRelayHuddleJoin,
        () => Effect.sync(() => ({ ...join.input() })),
        {
          onExpectedFailure: (cause) => Effect.sync(() => join.onEnd(Cause.squash(cause))),
          onComplete: () => Effect.sync(() => join.onEnd(null)),
        },
        // Here and not from the atom, which only keeps the last of several events.
      ).pipe(Stream.tap(([, event]) => Effect.sync(() => join.onEvent(event))));
    },
  });

  return {
    /** Everything about huddles on this computer. Empty while the flag is off. */
    huddles,
    /** Who rings this person now. Doesn't change with who is in which huddle. */
    huddleRings: rings,
    /** One conversation's huddle, or null. Changes only when that huddle does. */
    huddleIn: (environmentId: EnvironmentId, groupId: string) =>
      huddleIn(JSON.stringify([environmentId, groupId])),
    huddleAction: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:team-relay:huddle-action",
      tag: WS_METHODS.teamRelayHuddleAction,
      scheduler,
    }),
    /** In the huddle until the returned function is called. */
    joinHuddle: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      sessionId: string,
      join: HuddleSubscription,
    ) => {
      joins.set(sessionId, join);
      const unsubscribe = registry.subscribe(
        joined({ environmentId, input: { sessionId } }),
        () => undefined,
        { immediate: true },
      );
      return () => {
        joins.delete(sessionId);
        unsubscribe();
      };
    },
  };
}
