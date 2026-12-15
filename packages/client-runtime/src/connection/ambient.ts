import { type EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { request, subscribe } from "../rpc/client.ts";
import type { ConnectedEnvironment } from "./registry.ts";
import * as EnvironmentRegistry from "./registry.ts";

/** Reuse a token until it is this close to expiry; the host then mints a fresh one. */
const TOKEN_REFRESH_MARGIN_MS = 5 * 60_000;
/** How often the host checks whether its tokens are near expiry. */
const TOKEN_REFRESH_CHECK = Duration.minutes(10);

interface Offers {
  readonly environmentId: EnvironmentId;
  readonly connections: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly url: string;
    readonly token: string;
  }>;
}

const sameOffers = (left: ReadonlyArray<Offers>, right: ReadonlyArray<Offers>) =>
  left.length === right.length &&
  left.every(
    (entry, index) =>
      entry.environmentId === right[index]?.environmentId &&
      entry.connections.length === right[index]?.connections.length &&
      entry.connections.every(
        (connection, connectionIndex) =>
          connection.environmentId === right[index]?.connections[connectionIndex]?.environmentId &&
          connection.url === right[index]?.connections[connectionIndex]?.url &&
          connection.token === right[index]?.connections[connectionIndex]?.token,
      ),
  );

interface CachedToken {
  readonly session: ConnectedEnvironment["session"];
  readonly token: string;
  readonly expiresAtMs: number;
}

const sameConnected = (
  left: ReadonlyMap<EnvironmentId, ConnectedEnvironment>,
  right: ReadonlyMap<EnvironmentId, ConnectedEnvironment>,
) => {
  if (left.size !== right.size) return false;
  for (const [environmentId, entry] of left) {
    const other = right.get(environmentId);
    if (
      other === undefined ||
      other.session !== entry.session ||
      other.label !== entry.label ||
      other.httpBaseUrl !== entry.httpBaseUrl
    ) {
      return false;
    }
  }
  return true;
};

const logAndStop =
  (message: string) =>
  (cause: Cause.Cause<unknown>): Stream.Stream<never> =>
    Stream.fromEffect(Effect.logDebug(message, { cause })).pipe(Stream.drain);

/**
 * Lends this client's live connections to agents in the environments it connects
 * to: each mints a short-lived read-only token, offered to the others while its
 * serve stream stays open. Best-effort, so an older server or a session without
 * `access:write` never interrupts the app's own work.
 */
export const runAmbientConnectionsHost = Effect.fn("connection.ambientHost.run")(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const tokens = yield* Ref.make<ReadonlyMap<EnvironmentId, CachedToken>>(new Map());

  const tokenFor = Effect.fn("connection.ambientHost.tokenFor")(function* (
    environment: ConnectedEnvironment,
  ) {
    const now = yield* Clock.currentTimeMillis;
    const cached = (yield* Ref.get(tokens)).get(environment.environmentId);
    if (
      cached !== undefined &&
      cached.session === environment.session &&
      cached.expiresAtMs - now > TOKEN_REFRESH_MARGIN_MS
    ) {
      return cached.token;
    }
    const issued = yield* registry.run(
      environment.environmentId,
      request(WS_METHODS.ambientConnectionsIssue, {}),
    );
    const parsed = Date.parse(issued.expiresAt);
    const expiresAtMs = Number.isNaN(parsed) ? now : parsed;
    yield* Ref.update(tokens, (current) =>
      new Map(current).set(environment.environmentId, {
        session: environment.session,
        token: issued.token,
        expiresAtMs,
      }),
    );
    return issued.token;
  });

  const offersFor = Effect.fn("connection.ambientHost.offersFor")(function* (
    environments: ReadonlyMap<EnvironmentId, ConnectedEnvironment>,
  ): Effect.fn.Return<ReadonlyArray<Offers>> {
    const connected = [...environments.values()];
    if (connected.length < 2) return [];
    const issued = yield* Effect.forEach(
      connected,
      (environment) =>
        tokenFor(environment).pipe(
          Effect.map((token) => ({ environment, token })),
          Effect.catchCause((cause) =>
            Effect.logDebug("Ambient connections: could not get a read-only token here", {
              environmentId: environment.environmentId,
              cause,
            }).pipe(Effect.as({ environment, token: undefined })),
          ),
        ),
      { concurrency: "unbounded" },
    );
    const shareable: Array<{ environment: ConnectedEnvironment; token: string }> = [];
    for (const entry of issued) {
      if (entry.token !== undefined)
        shareable.push({ environment: entry.environment, token: entry.token });
    }
    if (shareable.length < 2) return [];
    return shareable
      .map((target) => ({
        environmentId: target.environment.environmentId,
        connections: shareable
          .filter((source) => source.environment.environmentId !== target.environment.environmentId)
          .map((source) => ({
            environmentId: source.environment.environmentId,
            label: source.environment.label,
            url: source.environment.httpBaseUrl,
            token: source.token,
          })),
      }))
      .filter((entry) => entry.connections.length > 0);
  });

  const topology = Stream.concat(
    Stream.fromEffect(SubscriptionRef.get(registry.connectedEnvironments)),
    SubscriptionRef.changes(registry.connectedEnvironments),
  ).pipe(Stream.changesWith((left, right) => sameConnected(left, right)));
  const refresh = Stream.tick(TOKEN_REFRESH_CHECK).pipe(
    Stream.drop(1),
    Stream.mapEffect(() => SubscriptionRef.get(registry.connectedEnvironments)),
  );

  yield* Stream.merge(topology, refresh).pipe(
    Stream.mapEffect(offersFor),
    Stream.changesWith((left, right) => sameOffers(left, right)),
    Stream.switchMap((offers) =>
      offers.length === 0
        ? Stream.empty
        : Stream.mergeAll(
            offers.map(({ environmentId, connections }) =>
              registry.runStream(
                environmentId,
                subscribe(WS_METHODS.ambientConnectionsServe, { connections }),
              ),
            ),
            { concurrency: "unbounded" },
          ).pipe(Stream.catchCause(logAndStop("Ambient connections: sharing stopped"))),
    ),
    Stream.runDrain,
  );
});
