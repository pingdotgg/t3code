import type {
  RelayManagedEndpoint,
  RelayManagedEndpointRuntimeConfig,
} from "@t3tools/contracts/relay";
import * as SpacetimeHttp from "@t3tools/spacetime-tunnel/http";
import {
  CONTROL_REPLY_HEADER,
  CONTROL_REPLY_PATH,
  ControlReply,
  FrameKind,
  RequestHead,
  SERVE_TUNNEL_PATH,
  ServeTunnelRequest,
  tunnelOrigin,
} from "@t3tools/spacetime-tunnel/protocol";
import { and, eq, lt } from "drizzle-orm";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as RelayDb from "../db.ts";
import { relaySpacetimeHosts, relaySpacetimeTunnels } from "../persistence/schema.ts";

// Experimental (`spacetime_tunnels`): the relay reaches a host through its control database (one
// reducer call per request; the host answers over HTTPS) and gives each client proof key its own
// tunnel database, with a new client identity per connect. Protocol: @t3tools/spacetime-tunnel.

const CLIENT_ACCESS_TTL = Duration.hours(24);
const HOST_REPLY_TIMEOUT = Duration.seconds(10);
const MAX_REPLY_BYTES = 64 * 1024;

export class SpacetimeTunnelError extends Schema.TaggedError<SpacetimeTunnelError>()(
  "SpacetimeTunnelError",
  {
    operation: Schema.Literals([
      "not-configured",
      "provision-host",
      "load-host",
      "open-tunnel",
      "host-request",
      "remove-host",
      "sweep",
    ]),
    environmentId: Schema.optionalKey(Schema.String),
    reason: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const where = this.environmentId ? ` for environment '${this.environmentId}'` : "";
    return `Spacetime tunnel '${this.operation}' failed${where}${this.reason ? `: ${this.reason}` : ""}`;
  }
}

/**
 * Pairs a host's reply with the relay request waiting for it. Either may arrive first. In the
 * Worker this needs a Durable Object, since the reply can reach another isolate.
 */
export class SpacetimeHostReplies extends Context.Service<
  SpacetimeHostReplies,
  {
    readonly deliver: (id: string, reply: ControlReply) => Effect.Effect<void>;
    readonly await: (
      id: string,
      timeout: Duration.Input,
    ) => Effect.Effect<Option.Option<ControlReply>>;
  }
>()("t3code-relay/environments/SpacetimeTunnels/SpacetimeHostReplies") {}

/** For a single process, such as the local relay. */
export const layerHostRepliesInMemory = Layer.sync(SpacetimeHostReplies, () => {
  const pending = new Map<string, { deferred: Deferred.Deferred<ControlReply>; at: number }>();
  // A reply nobody waited for must not stay forever.
  const slot = Effect.fnUntraced(function* (id: string) {
    const now = yield* Clock.currentTimeMillis;
    for (const [key, entry] of pending) {
      if (now - entry.at > Duration.toMillis(HOST_REPLY_TIMEOUT) * 3) pending.delete(key);
    }
    const existing = pending.get(id);
    if (existing) return existing.deferred;
    const deferred = Deferred.makeUnsafe<ControlReply>();
    pending.set(id, { deferred, at: now });
    return deferred;
  });
  return {
    deliver: Effect.fn("SpacetimeHostReplies.deliver")(function* (id, reply) {
      yield* Deferred.succeed(yield* slot(id), reply);
    }),
    await: Effect.fn("SpacetimeHostReplies.await")(function* (id, timeout) {
      return yield* Deferred.await(yield* slot(id)).pipe(
        Effect.timeoutOption(timeout),
        Effect.ensuring(Effect.sync(() => pending.delete(id))),
      );
    }),
  };
});

export interface SpacetimeTunnelsConfig {
  readonly server: string;
  /** The relay's own SpacetimeDB token; its identity owns every database the relay makes. */
  readonly token: Redacted.Redacted<string>;
  /** Starts every database name, so relays sharing a server never pick the same name. */
  readonly namespace: string;
  /** The built tunnel module from `@t3tools/spacetime-tunnel`. */
  readonly moduleBundle: Effect.Effect<Uint8Array>;
}

export interface HostKey {
  readonly userId: string;
  readonly environmentId: string;
}

export class SpacetimeTunnels extends Context.Service<
  SpacetimeTunnels,
  {
    readonly enabled: boolean;
    /** Makes the host's control database and identity, replacing any it had. */
    readonly provisionHost: (input: HostKey) => Effect.Effect<
      {
        readonly endpoint: RelayManagedEndpoint;
        readonly runtime: RelayManagedEndpointRuntimeConfig;
      },
      SpacetimeTunnelError
    >;
    /** An HTTP client whose requests reach the linked host through its control database. */
    readonly hostClient: (
      input: HostKey,
    ) => Effect.Effect<HttpClient.HttpClient, SpacetimeTunnelError>;
    /**
     * Makes or reuses the tunnel database for this host and client proof key, lets a new client
     * identity in, and has the host serve it.
     */
    readonly openTunnel: (
      input: HostKey & { readonly clientProofKeyThumbprint: string },
    ) => Effect.Effect<
      {
        readonly endpoint: RelayManagedEndpoint;
        readonly access: { readonly server: string; readonly token: string };
      },
      SpacetimeTunnelError
    >;
    /** The host whose webhook URLs carry this key: the last part of its control database's name. */
    readonly hookHost: (endpointKey: string) => Effect.Effect<HostKey | null, SpacetimeTunnelError>;
    /** Deletes the host's databases. Idempotent. */
    readonly removeHost: (input: HostKey) => Effect.Effect<void, SpacetimeTunnelError>;
    /** Deletes tunnel databases whose client access has expired. */
    readonly sweep: Effect.Effect<{ readonly deleted: number }, SpacetimeTunnelError>;
  }
>()("t3code-relay/environments/SpacetimeTunnels") {}

const disabled: SpacetimeTunnels["Service"] = {
  enabled: false,
  provisionHost: Effect.fn("SpacetimeTunnels.provisionHost")(function* (input) {
    return yield* new SpacetimeTunnelError({
      operation: "not-configured",
      environmentId: input.environmentId,
    });
  }),
  hostClient: Effect.fn("SpacetimeTunnels.hostClient")(function* (input) {
    return yield* new SpacetimeTunnelError({
      operation: "not-configured",
      environmentId: input.environmentId,
    });
  }),
  openTunnel: Effect.fn("SpacetimeTunnels.openTunnel")(function* (input) {
    return yield* new SpacetimeTunnelError({
      operation: "not-configured",
      environmentId: input.environmentId,
    });
  }),
  hookHost: () => Effect.succeed(null),
  removeHost: Effect.fn("SpacetimeTunnels.removeHost")(function* () {}),
  sweep: Effect.succeed({ deleted: 0 }),
};

/** The configured service, or the disabled one when this relay has no SpacetimeDB server. */
export const current = Effect.serviceOption(SpacetimeTunnels).pipe(
  Effect.map(Option.getOrElse(() => disabled)),
);

const isSpacetimeTunnelError = Schema.is(SpacetimeTunnelError);

export const endpointFor = (database: string): RelayManagedEndpoint => {
  const origin = tunnelOrigin(database);
  return {
    httpBaseUrl: `${origin}/`,
    wsBaseUrl: `${origin.replace(/^https:/u, "wss:")}/ws`,
    providerKind: "spacetime_tunnel",
  };
};

type HostRow = typeof relaySpacetimeHosts.$inferSelect;

const textEncoder = new TextEncoder();
const encodeRequestHead = Schema.encodeEffect(RequestHead);
const encodeServeTunnel = Schema.encodeEffect(ServeTunnelRequest);
const decodeControlReply = Schema.decodeUnknownEffect(ControlReply);

export const layer = (config: SpacetimeTunnelsConfig) =>
  Layer.effect(
    SpacetimeTunnels,
    Effect.gen(function* () {
      const db = yield* RelayDb.RelayDb;
      const random = yield* SecureRandom.SecureRandom;
      const replies = yield* SpacetimeHostReplies;
      const http = yield* HttpClient.HttpClient;
      const owner = { server: config.server, token: Redacted.value(config.token) };
      const withHttp = <A, E>(effect: Effect.Effect<A, E, HttpClient.HttpClient>) =>
        Effect.provideService(effect, HttpClient.HttpClient, http);

      const databaseName = (kind: "c" | "t", key: string) => `t3${kind}-${config.namespace}-${key}`;
      const newDatabaseName = (kind: "c" | "t") =>
        random.randomBytes(8).pipe(Effect.map((bytes) => databaseName(kind, Hex.encode(bytes))));

      const publish = (database: string) =>
        config.moduleBundle.pipe(
          Effect.flatMap((bundle) =>
            withHttp(SpacetimeHttp.publishDatabase({ ...owner, database, bundle })),
          ),
        );
      const deleteDatabase = (database: string) =>
        withHttp(SpacetimeHttp.deleteDatabase({ ...owner, database }));
      const allow = (database: string, identity: string, untilEpochMillis?: number) =>
        withHttp(SpacetimeHttp.allow({ ...owner, database }, identity, untilEpochMillis));

      const hostWhere = (input: HostKey) =>
        and(
          eq(relaySpacetimeHosts.userId, input.userId),
          eq(relaySpacetimeHosts.environmentId, input.environmentId),
        );
      const tunnelsWhere = (input: HostKey) =>
        and(
          eq(relaySpacetimeTunnels.userId, input.userId),
          eq(relaySpacetimeTunnels.environmentId, input.environmentId),
        );

      const loadHost = Effect.fn("relay.spacetime_tunnels.load_host")(function* (input: HostKey) {
        const rows = yield* db.select().from(relaySpacetimeHosts).where(hostWhere(input));
        const row = rows[0];
        if (row === undefined) {
          return yield* new SpacetimeTunnelError({
            operation: "load-host",
            environmentId: input.environmentId,
            reason: "this host has no Spacetime tunnel",
          });
        }
        return row;
      });

      const removeHost = Effect.fn("relay.spacetime_tunnels.remove_host_databases")(function* (
        input: HostKey,
      ) {
        const hosts = yield* db.select().from(relaySpacetimeHosts).where(hostWhere(input));
        const tunnels = yield* db.select().from(relaySpacetimeTunnels).where(tunnelsWhere(input));
        yield* Effect.forEach(
          [...hosts.map((row) => row.controlDatabase), ...tunnels.map((row) => row.database)],
          deleteDatabase,
          { concurrency: 4, discard: true },
        );
        yield* db.delete(relaySpacetimeTunnels).where(tunnelsWhere(input));
        yield* db.delete(relaySpacetimeHosts).where(hostWhere(input));
      });

      /** Sends one request to the host and waits for its reply. */
      const hostRequest = Effect.fn("relay.spacetime_tunnels.host_request")(function* (
        host: HostRow,
        request: {
          readonly method: string;
          readonly path: string;
          readonly headers: Readonly<Record<string, string>>;
          readonly body: Uint8Array;
        },
      ) {
        const replyId = yield* random.uuidV4();
        // JSON carries the stream number, so it stays below 2^53.
        const stream = BigInt(`0x${Hex.encode(yield* random.randomBytes(6))}`);
        const meta = yield* encodeRequestHead({
          method: request.method,
          path: request.path,
          headers: { ...request.headers, [CONTROL_REPLY_HEADER]: replyId },
        });
        const waiting = yield* replies.await(replyId, HOST_REPLY_TIMEOUT).pipe(Effect.forkChild);
        yield* withHttp(
          SpacetimeHttp.send(
            { ...owner, database: host.controlDatabase },
            { stream, seq: 0, kind: FrameKind.requestHead, meta, data: request.body },
          ),
        );
        const reply = yield* Fiber.join(waiting);
        if (Option.isNone(reply)) {
          return yield* new SpacetimeTunnelError({
            operation: "host-request",
            environmentId: host.environmentId,
            reason: "the host did not answer in time",
          });
        }
        return reply.value;
      });

      const makeHostClient = (host: HostRow) =>
        HttpClient.make((request, url) =>
          Effect.gen(function* () {
            const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
            const headers: Record<string, string> = { ...request.headers };
            if (request.body._tag === "Uint8Array") {
              headers["content-type"] = request.body.contentType;
            }
            const reply = yield* hostRequest(host, {
              method: request.method,
              path: `${url.pathname}${url.search}`,
              headers,
              body,
            });
            return HttpClientResponse.fromWeb(
              request,
              new Response(reply.body, {
                status: reply.status,
                headers: reply.contentType ? { "content-type": reply.contentType } : {},
              }),
            );
          }).pipe(
            Effect.mapError(
              (cause) =>
                new HttpClientError.HttpClientError({
                  reason: new HttpClientError.TransportError({ request, cause }),
                }),
            ),
          ),
        );

      const failWith =
        (operation: SpacetimeTunnelError["operation"], environmentId?: string) =>
        (cause: unknown) =>
          isSpacetimeTunnelError(cause)
            ? cause
            : new SpacetimeTunnelError({
                operation,
                ...(environmentId === undefined ? {} : { environmentId }),
                cause,
              });

      const ensureTunnelDatabase = Effect.fn("relay.spacetime_tunnels.ensure_tunnel_database")(
        function* (
          host: HostRow,
          input: HostKey & { readonly clientProofKeyThumbprint: string },
          allowedUntil: string,
        ) {
          const key = and(
            tunnelsWhere(input),
            eq(relaySpacetimeTunnels.clientProofKeyThumbprint, input.clientProofKeyThumbprint),
          );
          const existing = (yield* db.select().from(relaySpacetimeTunnels).where(key))[0];
          if (existing) return existing.database;
          const created = yield* newDatabaseName("t");
          yield* publish(created);
          yield* allow(created, host.hostIdentity);
          const inserted = yield* db
            .insert(relaySpacetimeTunnels)
            .values({
              userId: input.userId,
              environmentId: input.environmentId,
              clientProofKeyThumbprint: input.clientProofKeyThumbprint,
              database: created,
              allowedUntil,
              createdAt: DateTime.formatIso(yield* DateTime.now),
            })
            .onConflictDoNothing()
            .returning({ database: relaySpacetimeTunnels.database });
          if (inserted[0]) return inserted[0].database;
          // A concurrent connect from the same client made one first; use that.
          yield* deleteDatabase(created);
          const winner = (yield* db.select().from(relaySpacetimeTunnels).where(key))[0];
          if (winner) return winner.database;
          return yield* new SpacetimeTunnelError({
            operation: "open-tunnel",
            environmentId: input.environmentId,
            reason: "the tunnel database vanished while opening",
          });
        },
      );

      return SpacetimeTunnels.of({
        enabled: true,
        provisionHost: Effect.fn("relay.spacetime_tunnels.provision_host")(function* (input) {
          return yield* Effect.gen(function* () {
            yield* removeHost(input);
            const controlDatabase = yield* newDatabaseName("c");
            const host = yield* withHttp(SpacetimeHttp.createIdentity(config.server));
            yield* publish(controlDatabase);
            yield* allow(controlDatabase, host.identity);
            yield* db.insert(relaySpacetimeHosts).values({
              userId: input.userId,
              environmentId: input.environmentId,
              server: config.server,
              controlDatabase,
              hostIdentity: host.identity,
              createdAt: DateTime.formatIso(yield* DateTime.now),
            });
            return {
              endpoint: endpointFor(controlDatabase),
              runtime: {
                providerKind: "spacetime_tunnel" as const,
                connectorToken: host.token,
                spacetime: { server: config.server, database: controlDatabase },
              },
            };
          }).pipe(Effect.mapError(failWith("provision-host", input.environmentId)));
        }),
        hostClient: Effect.fn("relay.spacetime_tunnels.host_client")(function* (input) {
          const host = yield* loadHost(input).pipe(
            Effect.mapError(failWith("load-host", input.environmentId)),
          );
          return makeHostClient(host);
        }),
        hookHost: Effect.fn("relay.spacetime_tunnels.hook_host")(function* (endpointKey) {
          const rows = yield* db
            .select({
              userId: relaySpacetimeHosts.userId,
              environmentId: relaySpacetimeHosts.environmentId,
            })
            .from(relaySpacetimeHosts)
            .where(eq(relaySpacetimeHosts.controlDatabase, databaseName("c", endpointKey)))
            .pipe(Effect.mapError(failWith("load-host")));
          return rows[0] ?? null;
        }),
        openTunnel: Effect.fn("relay.spacetime_tunnels.open_tunnel")(function* (input) {
          return yield* Effect.gen(function* () {
            const host = yield* loadHost(input);
            const allowedUntil = DateTime.addDuration(yield* DateTime.now, CLIENT_ACCESS_TTL);
            const allowedUntilIso = DateTime.formatIso(allowedUntil);
            const database = yield* ensureTunnelDatabase(host, input, allowedUntilIso);
            const client = yield* withHttp(SpacetimeHttp.createIdentity(config.server));
            yield* allow(database, client.identity, allowedUntil.epochMilliseconds);
            yield* db
              .update(relaySpacetimeTunnels)
              .set({ allowedUntil: allowedUntilIso })
              .where(eq(relaySpacetimeTunnels.database, database));
            // Event rows reach only current subscribers, so the host must be serving it first.
            const served = yield* hostRequest(host, {
              method: "POST",
              path: SERVE_TUNNEL_PATH,
              headers: { "content-type": "application/json" },
              body: textEncoder.encode(yield* encodeServeTunnel({ database })),
            });
            if (served.status !== 200) {
              return yield* new SpacetimeTunnelError({
                operation: "open-tunnel",
                environmentId: input.environmentId,
                reason: `the host refused to serve its tunnel (${served.status})`,
              });
            }
            return {
              endpoint: endpointFor(database),
              access: { server: config.server, token: client.token },
            };
          }).pipe(Effect.mapError(failWith("open-tunnel", input.environmentId)));
        }),
        removeHost: Effect.fn("relay.spacetime_tunnels.remove_host")(function* (input) {
          yield* removeHost(input).pipe(
            Effect.mapError(failWith("remove-host", input.environmentId)),
          );
        }),
        sweep: Effect.gen(function* () {
          const now = DateTime.formatIso(yield* DateTime.now);
          const expired = yield* db
            .select()
            .from(relaySpacetimeTunnels)
            .where(lt(relaySpacetimeTunnels.allowedUntil, now));
          yield* Effect.forEach(
            expired,
            (row) =>
              deleteDatabase(row.database).pipe(
                Effect.andThen(
                  db
                    .delete(relaySpacetimeTunnels)
                    .where(
                      and(
                        eq(relaySpacetimeTunnels.database, row.database),
                        lt(relaySpacetimeTunnels.allowedUntil, now),
                      ),
                    ),
                ),
              ),
            { concurrency: 4, discard: true },
          );
          return { deleted: expired.length };
        }).pipe(
          Effect.mapError(failWith("sweep")),
          Effect.withSpan("relay.spacetime_tunnels.sweep"),
        ),
      });
    }),
  );

/** Where hosts post their replies. Unauthenticated: the reply id is a secret only the host saw. */
export const layerReplyRoute = HttpRouter.add(
  "POST",
  `${CONTROL_REPLY_PATH}/:id`,
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const { id } = yield* HttpRouter.params;
    const replies = yield* SpacetimeHostReplies;
    const length = Number(request.headers["content-length"] ?? "0");
    if (!id || length > MAX_REPLY_BYTES) return HttpServerResponse.empty({ status: 400 });
    const reply = yield* request.text.pipe(Effect.flatMap(decodeControlReply), Effect.option);
    if (Option.isNone(reply)) return HttpServerResponse.empty({ status: 400 });
    yield* replies.deliver(id, reply.value);
    return HttpServerResponse.empty({ status: 204 });
  }),
);
