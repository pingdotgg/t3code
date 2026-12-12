/**
 * FleetBroker - runs Home's calls in other environments: through a desktop window's relay
 * (`fleet.connect`/`fleet.invoke`/`fleet.respond`) where one reaches the environment, otherwise
 * over this server's peer link (`t3_fleet_invoke`), so a server without a window can run Home.
 *
 * @module FleetBroker
 */
import {
  type EnvironmentId,
  type FleetEnvironment,
  type FleetHostRegistration,
  type FleetHostRequest,
  type FleetHostResponse,
  type PeerLinkName,
  FleetInvokeInput,
  FleetResults,
  OrchestratorMcpFailure,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import type * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SynchronizedRef from "effect/SynchronizedRef";

import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";

// One compiled decoder per operation; results cross the relay and links untyped.
const decodeResult = Object.fromEntries(
  Object.entries(FleetResults).map(([op, schema]) => [op, Schema.decodeUnknownEffect(schema)]),
) as {
  readonly [Op in keyof typeof FleetResults]: (
    input: unknown,
  ) => Effect.Effect<unknown, Schema.SchemaError>;
};

/** Long enough for a slow launch on a remote machine; reads finish far sooner. */
const REQUEST_TIMEOUT = Duration.seconds(90);

export interface FleetReach {
  /** Whether a desktop renderer is relaying. */
  readonly hostConnected: boolean;
  /** What the relay reaches, then this server's linked environments it does not. */
  readonly environments: ReadonlyArray<FleetEnvironment>;
}

export class FleetBroker extends Context.Service<
  FleetBroker,
  {
    readonly connect: (
      registration: FleetHostRegistration,
    ) => Effect.Effect<Stream.Stream<FleetHostRequest>>;
    readonly respond: (response: FleetHostResponse) => Effect.Effect<void>;
    readonly reach: Effect.Effect<FleetReach>;
    /**
     * Runs one operation in another environment and decodes its result. Over a link, the peer
     * enforces `limits`, the caller's modes; without them only a relay is used.
     */
    readonly invoke: (
      environmentId: EnvironmentId,
      invoke: FleetInvokeInput,
      limits?: PeerMcpClient.PeerCallLimits,
    ) => Effect.Effect<unknown, OrchestratorMcpFailure>;
  }
>()("t3/home/FleetBroker") {}

interface Host {
  readonly queue: Queue.Queue<FleetHostRequest, Cause.Done>;
  readonly environments: ReadonlyArray<FleetEnvironment>;
}

interface Pending {
  readonly queue: Host["queue"];
  readonly deferred: Deferred.Deferred<unknown, OrchestratorMcpFailure>;
}

interface State {
  readonly host: Host | null;
  readonly pending: ReadonlyMap<string, Pending>;
}

const RELAY_DISCONNECTED = "The desktop window relaying Home's calls disconnected.";

/**
 * Whether a call failed because its relay went away while the call was out, so the same call can
 * succeed once a relay registers again.
 */
export const isRelayLoss = (error: OrchestratorMcpFailure) =>
  error.code === "environment_unavailable" && error.message === RELAY_DISCONNECTED;

const unavailable = (message: string) =>
  new OrchestratorMcpFailure({ code: "environment_unavailable", message });

/** How long a cloud machine's fork call waits for its host to register again. */
const HOST_RECONNECT_BUDGET_SECONDS = 45;

/**
 * Waits for a cloud machine's host to register again, up to a bound. Starting a fork batch pauses
 * the machine to capture it, which drops the host's connection until its next pass.
 */
export const awaitHostReconnect = Effect.gen(function* () {
  const broker = yield* FleetBroker;
  for (
    let waited = 0;
    waited < HOST_RECONNECT_BUDGET_SECONDS && !(yield* broker.reach).hostConnected;
    waited += 1
  )
    yield* Effect.sleep("1 second");
});

/**
 * Set, the only environment ids (comma-separated) a desktop window may relay Home's calls to, so a
 * window that also reaches another trust domain cannot carry Home into it. Empty relays none. Peer
 * links are configured on this server, inside its own trust domain, and are not filtered.
 */
const RELAY_ALLOWLIST_ENV = "T3CODE_HOME_RELAY_ALLOWED_ENVIRONMENTS";

const encodeInvoke = Schema.encodeEffect(FleetInvokeInput);
const FleetInvokeOverLink = Schema.Struct({ result: Schema.Unknown });

const make = Effect.gen(function* () {
  const crypto = yield* SecureRandom.SecureRandom;
  const links = yield* PeerLinks.PeerLinks;
  const peers = yield* PeerMcpClient.PeerMcpClient;
  const state = yield* SynchronizedRef.make<State>({ host: null, pending: new Map() });
  const allowlist = (yield* HostProcess.Environment)[RELAY_ALLOWLIST_ENV]
    ?.split(",")
    .map((entry) => entry.trim());
  const relayAllowed = (environmentId: EnvironmentId) =>
    allowlist === undefined || allowlist.includes(environmentId);

  const linkedEnvironments = (links.disabled === undefined ? links.names : Effect.succeed([])).pipe(
    Effect.orElseSucceed((): ReadonlyArray<PeerLinkName> => []),
  );

  const decode = (invoke: FleetInvokeInput, result: unknown) =>
    decodeResult[invoke.request.op](result).pipe(
      Effect.mapError(() =>
        unavailable("The other environment answered in a shape this version cannot read."),
      ),
    );

  const invokeOverLink = Effect.fn("FleetBroker.invokeOverLink")(function* (
    environmentId: EnvironmentId,
    invoke: FleetInvokeInput,
    limits: PeerMcpClient.PeerCallLimits,
  ) {
    const args = yield* encodeInvoke(invoke).pipe(
      Effect.mapError(() => unavailable("This call could not be sent over the link.")),
    );
    const { result } = yield* peers.call({
      environmentId,
      tool: "t3_fleet_invoke",
      arguments: args,
      limits,
      success: FleetInvokeOverLink,
    });
    return yield* decode(invoke, result);
  });

  // Ends one host generation and fails what it still owed.
  const retire = (queue: Host["queue"]) =>
    SynchronizedRef.modifyEffect(state, (current) => {
      const owed = [...current.pending].filter(([, entry]) => entry.queue === queue);
      const pending = new Map(current.pending);
      for (const [requestId] of owed) pending.delete(requestId);
      const host = current.host?.queue === queue ? null : current.host;
      return Effect.gen(function* () {
        yield* Queue.shutdown(queue);
        yield* Effect.forEach(
          owed,
          ([, entry]) => Deferred.fail(entry.deferred, unavailable(RELAY_DISCONNECTED)),
          { discard: true },
        );
        return [undefined, { host, pending }] as const;
      });
    });

  const acquire = Effect.fn("FleetBroker.acquire")(function* (registration: FleetHostRegistration) {
    const queue = yield* Queue.unbounded<FleetHostRequest, Cause.Done>();
    const previous = yield* SynchronizedRef.modify(state, (current) => [
      current.host,
      {
        ...current,
        host: {
          queue,
          environments: registration.environments.filter((environment) =>
            relayAllowed(environment.environmentId),
          ),
        },
      },
    ]);
    if (previous !== null) yield* retire(previous.queue);
    return queue;
  });

  return FleetBroker.of({
    connect: Effect.fn("FleetBroker.connect")(function (registration) {
      return Effect.succeed(
        Stream.unwrap(
          Effect.acquireRelease(acquire(registration), retire).pipe(
            Effect.map((queue) => Stream.fromQueue(queue)),
          ),
        ),
      );
    }),

    respond: Effect.fn("FleetBroker.respond")(function* (response) {
      const entry = yield* SynchronizedRef.modify(state, (current) => {
        const found = current.pending.get(response.requestId);
        if (found === undefined) return [undefined, current] as const;
        const pending = new Map(current.pending);
        pending.delete(response.requestId);
        return [found, { ...current, pending }] as const;
      });
      if (entry === undefined) return;
      if ("failure" in response) {
        yield* Deferred.fail(entry.deferred, response.failure);
      } else {
        yield* Deferred.succeed(entry.deferred, response.result);
      }
    }),

    reach: Effect.gen(function* () {
      const { host } = yield* SynchronizedRef.get(state);
      const relayed = host?.environments ?? [];
      const seen = new Set(relayed.map((environment) => environment.environmentId));
      const linked = (yield* linkedEnvironments)
        .filter((name) => !seen.has(name.environmentId))
        .map((name) => ({ environmentId: name.environmentId, label: name.label, connected: true }));
      return { hostConnected: host !== null, environments: [...relayed, ...linked] };
    }),

    invoke: Effect.fn("FleetBroker.invoke")(function* (environmentId, invoke, limits) {
      if (limits !== undefined) {
        const { host } = yield* SynchronizedRef.get(state);
        const relayed = host?.environments.some(
          (environment) => environment.environmentId === environmentId,
        );
        if (
          relayed !== true &&
          (yield* linkedEnvironments).some((name) => name.environmentId === environmentId)
        )
          return yield* invokeOverLink(environmentId, invoke, limits);
      }
      if (!relayAllowed(environmentId)) {
        return yield* unavailable(
          `Environment ${environmentId} is not allowed for desktop Home relay on this server. Add it to ${RELAY_ALLOWLIST_ENV}, or link this server to it.`,
        );
      }
      const requestId = yield* crypto.uuidV4().pipe(Effect.orDie);
      const deferred = yield* Deferred.make<unknown, OrchestratorMcpFailure>();
      const offered = yield* SynchronizedRef.modifyEffect(state, (current) => {
        const host = current.host;
        if (host === null) {
          return Effect.succeed([
            Option.some(
              unavailable(
                `No desktop window or peer link reaches environment ${environmentId}. Open the T3 Code desktop app, or link this server to it.`,
              ),
            ),
            current,
          ] as const);
        }
        const environment = host.environments.find(
          (candidate) => candidate.environmentId === environmentId,
        );
        if (environment === undefined || !environment.connected) {
          return Effect.succeed([
            Option.some(
              unavailable(
                environment === undefined
                  ? `Environment ${environmentId} is not connected to this desktop.`
                  : `Environment ${environment.label} is offline.`,
              ),
            ),
            current,
          ] as const);
        }
        const pending = new Map(current.pending);
        pending.set(requestId, { queue: host.queue, deferred });
        return Queue.offer(host.queue, { requestId, environmentId, invoke }).pipe(
          Effect.as([Option.none(), { ...current, pending }] as const),
        );
      });
      if (Option.isSome(offered)) return yield* offered.value;
      const settled = yield* Deferred.await(deferred).pipe(
        Effect.timeoutOption(REQUEST_TIMEOUT),
        Effect.ensuring(
          SynchronizedRef.update(state, (current) => {
            if (!current.pending.has(requestId)) return current;
            const pending = new Map(current.pending);
            pending.delete(requestId);
            return { ...current, pending };
          }),
        ),
      );
      if (Option.isNone(settled)) {
        return yield* unavailable("The other environment did not answer in time.");
      }
      return yield* decode(invoke, settled.value);
    }),
  });
});

export const layer = Layer.effect(FleetBroker, make);
