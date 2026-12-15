import {
  type AmbientConnection,
  AmbientConnectionError,
  type AmbientConnectionsEvent,
  type AmbientConnectionToken,
  type AppConnectedEnvironment,
  type EnvironmentId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";

import type * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";

/** A read-only credential an app connection may use to reach another environment it is connected to. */
export const AMBIENT_TOKEN_TTL = Duration.hours(12);

/** More offers than any app has connected environments; the rest are dropped. */
const MAX_AMBIENT_CONNECTIONS = 64;

export interface AmbientConnectionTarget {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly url: string;
  readonly token: string;
}

/**
 * Environments a T3 Code app using this server is connected to right now and
 * lends to agents here for read-only tool calls. Registration belongs to an app
 * RPC connection: it ends when that connection's serve stream closes (or the
 * server restarts), so nothing here outlives the app that offered it.
 */
export class AmbientConnections extends Context.Service<
  AmbientConnections,
  {
    /** Registers the offered environments until the returned stream is closed. */
    readonly serve: (
      connections: ReadonlyArray<AmbientConnection>,
    ) => Stream.Stream<AmbientConnectionsEvent, AmbientConnectionError>;
    /** The current target for an environment, if any app connection offers it. */
    readonly resolve: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<AmbientConnectionTarget>>;
    /** The offered environments, as agents see them. */
    readonly list: Effect.Effect<ReadonlyArray<AppConnectedEnvironment>>;
  }
>()("t3/peer/AmbientConnections") {}

const normalizedBaseUrl = (value: string): string | undefined => {
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" && url.protocol !== "http:") return undefined;
    if (url.username.length > 0 || url.password.length > 0) return undefined;
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
};

/**
 * Mints a short-lived read-only MCP session on this environment for an app
 * connection that asked through its normal authenticated session. The session
 * is an ordinary MCP client to `/mcp`: read tools work, writes are refused, and
 * it shows up in Sharing & access until revoked or expired.
 */
export const issueAmbientToken = (
  auth: EnvironmentAuth.EnvironmentAuth["Service"],
): Effect.Effect<AmbientConnectionToken, AmbientConnectionError> =>
  auth
    .issueMcpClientSession({
      label: "App-connected environments (read-only)",
      access: "read-only",
      peerLink: false,
      client: { deviceType: "bot" },
      ttl: AMBIENT_TOKEN_TTL,
    })
    .pipe(
      Effect.map((issued) => ({
        token: issued.token,
        expiresAt: DateTime.formatIso(issued.expiresAt),
      })),
      Effect.tapError((cause) =>
        Effect.logWarning("Could not issue an ambient connection credential.", { cause }),
      ),
      Effect.mapError(
        () =>
          new AmbientConnectionError({
            message: "Could not issue a read-only credential for app-connected environments.",
          }),
      ),
    );

const make = Effect.gen(function* () {
  const environment = yield* ServerEnvironment.ServerEnvironment;
  const ownEnvironmentId = yield* environment.getEnvironmentId;
  const nextOwner = yield* Ref.make(0);
  const offers = yield* Ref.make<
    ReadonlyMap<number, ReadonlyMap<EnvironmentId, AmbientConnectionTarget>>
  >(new Map());

  const serve: AmbientConnections["Service"]["serve"] = (connections) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const owner = yield* Ref.updateAndGet(nextOwner, (current) => current + 1);
        const targets = new Map<EnvironmentId, AmbientConnectionTarget>();
        for (const connection of connections.slice(0, MAX_AMBIENT_CONNECTIONS)) {
          if (
            connection.environmentId === ownEnvironmentId ||
            targets.has(connection.environmentId)
          ) {
            continue;
          }
          const url = normalizedBaseUrl(connection.url);
          if (url === undefined) continue;
          targets.set(connection.environmentId, {
            environmentId: connection.environmentId,
            label: connection.label,
            url,
            token: connection.token,
          });
        }
        yield* Ref.update(offers, (current) => new Map(current).set(owner, targets));
        const withdraw = Ref.update(offers, (current) => {
          if (!current.has(owner)) return current;
          const next = new Map(current);
          next.delete(owner);
          return next;
        });
        return Stream.concat(Stream.make({ type: "ready" as const }), Stream.never).pipe(
          Stream.ensuring(withdraw),
        );
      }),
    );

  const resolve: AmbientConnections["Service"]["resolve"] = (environmentId) =>
    Ref.get(offers).pipe(
      Effect.map((current) => {
        let found = Option.none<AmbientConnectionTarget>();
        let newest = -1;
        for (const [owner, targets] of current) {
          if (owner <= newest) continue;
          const target = targets.get(environmentId);
          if (target === undefined) continue;
          newest = owner;
          found = Option.some(target);
        }
        return found;
      }),
    );

  const list: AmbientConnections["Service"]["list"] = Ref.get(offers).pipe(
    Effect.map((current) => {
      const byEnvironment = new Map<EnvironmentId, AppConnectedEnvironment>();
      for (const owner of [...current.keys()].sort((a, b) => a - b)) {
        for (const target of current.get(owner)?.values() ?? []) {
          byEnvironment.set(target.environmentId, {
            environmentId: target.environmentId,
            label: target.label,
            access: "read-only",
          });
        }
      }
      return [...byEnvironment.values()].sort(
        (a, b) => a.label.localeCompare(b.label) || a.environmentId.localeCompare(b.environmentId),
      );
    }),
  );

  return AmbientConnections.of({ serve, resolve, list });
});

export const layer = Layer.effect(AmbientConnections, make);
