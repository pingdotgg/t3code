import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestClock from "effect/testing/TestClock";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  ConnectionTransientError,
  RelayConnectionTarget,
  SshConnectionTarget,
  type PreparedConnection,
} from "./model.ts";
import * as ConnectionResolver from "./resolver.ts";

const sshTarget = (connectionId: string) =>
  new SshConnectionTarget({
    environmentId: EnvironmentId.make("environment-1"),
    label: "Test environment",
    connectionId,
  });

const ENTRY: ConnectionCatalogEntry = {
  target: sshTarget("ssh-first"),
  profile: Option.none(),
  enabled: true,
  alternateRoutes: [{ target: sshTarget("ssh-second"), profile: Option.none() }],
};

describe("ConnectionDriver", () => {
  it.effect("a silent route's network failure does not hide an answered route's refusal", () =>
    Effect.gen(function* () {
      const refused = new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
      });
      const attempted: Array<string> = [];
      const error = yield* ConnectionDriver.connectOverRoutes(
        ENTRY,
        (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target === ENTRY.target ? "answered" : "silent",
          ),
        (route) => {
          attempted.push(route.target.label);
          return route.target === ENTRY.target
            ? Effect.fail(refused)
            : Effect.fail(
                new ConnectionTransientError({ reason: "transport", detail: "Timed out." }),
              );
        },
      ).pipe(Effect.scoped, Effect.flip);

      // A refusal does not retry, so the silent route still gets its chance to connect.
      expect(attempted).toHaveLength(2);
      expect(error).toBe(refused);
    }),
  );

  it.effect("connects over a late-answering route without waiting for still-silent routes", () =>
    Effect.gen(function* () {
      const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
      const dead = new BearerConnectionTarget({ ...environment, connectionId: "dead-tailnet" });
      const slow = new BearerConnectionTarget({ ...environment, connectionId: "slow-lan" });
      const connection = {
        prepared: { target: slow } as PreparedConnection,
        session: {} as RpcSession.RpcSession,
      };
      let deadCheckInterrupted = false;
      const attempted: Array<string> = [];

      const fiber = yield* ConnectionDriver.connectOverRoutes(
        {
          target: dead,
          profile: Option.none(),
          enabled: true,
          alternateRoutes: [{ target: slow, profile: Option.none() }],
        },
        (route) =>
          route.target === dead
            ? Effect.sleep("2500 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("silent"),
                Effect.onInterrupt(() =>
                  Effect.sync(() => {
                    deadCheckInterrupted = true;
                  }),
                ),
              )
            : Effect.sleep("600 millis").pipe(Effect.as<ConnectionDriver.RouteCheck>("answered")),
        (route) => {
          attempted.push(route.target === dead ? "dead-tailnet" : "slow-lan");
          return Effect.succeed(connection);
        },
      ).pipe(Effect.scoped, Effect.forkChild);

      yield* TestClock.adjust("600 millis");

      const exit = fiber.pollUnsafe();
      expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
        connection.prepared,
      );
      expect(attempted).toEqual(["slow-lan"]);
      expect(deadCheckInterrupted).toBe(true);
    }),
  );

  it.effect.each([
    { routeOrder: "responsive", expected: ["relay", "first-late", "second-late"] },
    { routeOrder: "saved", expected: ["first-late", "second-late"] },
  ] as const)(
    "uses $routeOrder order when preferred routes answer after the head start",
    ({ routeOrder, expected }) =>
      Effect.gen(function* () {
        const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
        const firstLate = new BearerConnectionTarget({
          ...environment,
          connectionId: "first-late",
        });
        const secondLate = new BearerConnectionTarget({
          ...environment,
          connectionId: "second-late",
        });
        const stillSilent = new BearerConnectionTarget({
          ...environment,
          connectionId: "still-silent",
        });
        const relay = new RelayConnectionTarget(environment);
        const connection = {
          prepared: { target: secondLate } as PreparedConnection,
          session: {} as RpcSession.RpcSession,
        };
        const attempted: Array<string> = [];

        const fiber = yield* ConnectionDriver.connectOverRoutes(
          {
            target: firstLate,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [
              { target: secondLate, profile: Option.none() },
              { target: stillSilent, profile: Option.none() },
              { target: relay, profile: Option.none() },
            ],
          },
          (route) => {
            if (route.target === relay)
              return Effect.succeed<ConnectionDriver.RouteCheck>("unchecked");
            if (route.target === firstLate)
              return Effect.sleep("600 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("answered"),
              );
            if (route.target === secondLate)
              return Effect.sleep("550 millis").pipe(
                Effect.as<ConnectionDriver.RouteCheck>("answered"),
              );
            return Effect.sleep("2500 millis").pipe(
              Effect.as<ConnectionDriver.RouteCheck>("silent"),
            );
          },
          (route) => {
            if (route.target === relay) {
              attempted.push("relay");
              return Effect.sleep("300 millis").pipe(
                Effect.andThen(
                  Effect.fail(
                    new ConnectionTransientError({
                      reason: "transport",
                      detail: "Relay unavailable.",
                    }),
                  ),
                ),
              );
            }
            if (route.target === firstLate) {
              attempted.push("first-late");
              return Effect.fail(
                new ConnectionTransientError({
                  reason: "transport",
                  detail: "First route failed.",
                }),
              );
            }
            attempted.push("second-late");
            return Effect.succeed(connection);
          },
          routeOrder,
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust("800 millis");

        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
          connection.prepared,
        );
        expect(attempted).toEqual(expected);
      }),
  );

  describe("publish-only relay", () => {
    const environment = { environmentId: EnvironmentId.make("environment-1"), label: "Host" };
    const relay = {
      target: new RelayConnectionTarget(environment),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "tunnel",
        failureCause: "tunnel_not_enabled",
        detail: "The host only publishes activity.",
      }),
    };
    const unreachable = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "unreachable" }),
      profile: Option.none(),
      failure: new ConnectionTransientError({
        reason: "transport",
        detail: "The host is restarting.",
      }),
    };

    it.effect.each([
      {
        name: "keeps the refusal when relay is the only route",
        primary: relay,
        alternates: [],
        expected: relay.failure,
      },
      {
        name: "allows retries when a direct route cannot reach the host",
        primary: unreachable,
        alternates: [relay],
        expected: unreachable.failure,
      },
    ])("$name", ({ primary, alternates, expected }) =>
      Effect.gen(function* () {
        const routes = [primary, ...alternates];
        const error = yield* ConnectionDriver.connectOverRoutes(
          {
            target: primary.target,
            profile: primary.profile,
            enabled: true,
            alternateRoutes: alternates,
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) => Effect.fail(routes.find(({ target }) => target === route.target)!.failure),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toBe(expected);
      }),
    );

    it.effect("still tries a later silent direct route after the first one fails", () =>
      Effect.gen(function* () {
        const usable = new BearerConnectionTarget({ ...environment, connectionId: "usable" });
        const connection = {
          prepared: { target: usable } as PreparedConnection,
          session: {} as RpcSession.RpcSession,
        };
        const lease = yield* ConnectionDriver.connectOverRoutes(
          {
            target: unreachable.target,
            profile: Option.none(),
            enabled: true,
            alternateRoutes: [{ target: usable, profile: Option.none() }, relay],
          },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "silent",
            ),
          (route) =>
            route.target === usable
              ? Effect.succeed(connection)
              : Effect.fail(route.target === relay.target ? relay.failure : unreachable.failure),
        ).pipe(Effect.scoped);

        expect(lease.prepared).toBe(connection.prepared);
      }),
    );
  });

  describe("direct-header bearer handshake diagnosis", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const target = new BearerConnectionTarget({
      environmentId,
      label: "Mac mini",
      connectionId: "bearer-1",
    });
    const entry: ConnectionCatalogEntry = {
      target,
      profile: Option.none(),
      enabled: true,
      alternateRoutes: [],
    };
    const transportFailure = new ConnectionTransientError({
      reason: "transport",
      detail: "Mac mini could not establish a WebSocket connection.",
      hop: "server",
      via: "direct",
    });

    const makeDriverLayer = (input: {
      readonly socketHeaders?: Readonly<Record<string, string>>;
      readonly fetchResponse: () => Promise<Response>;
    }) => {
      const fetchCalls: Array<string> = [];
      const prepared: PreparedConnection = {
        environmentId,
        label: "Mac mini",
        httpBaseUrl: "https://host.example.test",
        socketUrl: "wss://host.example.test/ws",
        ...(input.socketHeaders ? { socketHeaders: input.socketHeaders } : {}),
        httpAuthorization: { _tag: "Bearer", token: "legacy-bearer-token" },
        target,
      };
      const layer = ConnectionDriver.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ConnectionResolver.ConnectionResolver, {
              prepare: () => Effect.succeed(prepared),
              prepareForUpdate: () => Effect.die("unused"),
            }),
            Layer.succeed(RpcSession.RpcSessionFactory, {
              connect: () =>
                Effect.succeed({
                  ready: Effect.fail(transportFailure),
                  initialConfig: Effect.fail(transportFailure),
                } as unknown as RpcSession.RpcSession),
            }),
            Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
              authorizeBearer: () => Effect.die("unused"),
              rememberCheckedDescriptor: () => Effect.void,
              authorizeDpop: () => Effect.die("unused"),
              authorizeDirectDpop: () => Effect.die("unused"),
              authorizeDirectDpopHttp: () => Effect.die("unused"),
              authorizeDpopHttp: () => Effect.die("unused"),
              renewDpopBeforeExpiry: () => Effect.void,
            }),
            FetchHttpClient.layer.pipe(
              Layer.provide(
                Layer.succeed(FetchHttpClient.Fetch, (url) => {
                  fetchCalls.push(String(url));
                  return input.fetchResponse();
                }),
              ),
            ),
          ),
        ),
      );
      return { layer, fetchCalls };
    };

    it.effect.each([
      { credentialFailureReason: "session_expired", expectedCause: "session_expired" },
      { credentialFailureReason: "session_revoked", expectedCause: "session_revoked" },
    ] as const)(
      "probes /api/auth/websocket-ticket/rpc on direct-header bearer handshake failure ($credentialFailureReason)",
      ({ credentialFailureReason, expectedCause }) =>
        Effect.gen(function* () {
          const { layer, fetchCalls } = makeDriverLayer({
            socketHeaders: { authorization: "Bearer legacy-bearer-token" },
            fetchResponse: () =>
              Promise.resolve(
                Response.json(
                  {
                    _tag: "EnvironmentAuthInvalidError",
                    code: "auth_invalid",
                    reason: "invalid_credential",
                    credentialFailureReason,
                    traceId: `trace-${credentialFailureReason}`,
                  },
                  { status: 401 },
                ),
              ),
          });

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toMatchObject({
            _tag: "ConnectionBlockedError",
            reason: "authentication",
            failureCause: expectedCause,
            hop: "server",
            via: "direct",
            traceId: `trace-${credentialFailureReason}`,
          });
          expect(fetchCalls).toEqual(["https://host.example.test/api/auth/websocket-ticket/rpc"]);
        }),
    );

    it.effect(
      "keeps the transport error when the bearer credential is still valid on the probe",
      () =>
        Effect.gen(function* () {
          const { layer, fetchCalls } = makeDriverLayer({
            socketHeaders: { authorization: "Bearer legacy-bearer-token" },
            fetchResponse: () =>
              Promise.resolve(
                Response.json({
                  ticket: "still-valid-ticket",
                  expiresAt: "2026-06-06T01:00:00.000Z",
                }),
              ),
          });

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toBe(transportFailure);
          expect(fetchCalls).toEqual(["https://host.example.test/api/auth/websocket-ticket/rpc"]);
        }),
    );

    it.effect("does not probe on transport failure when socketHeaders are absent", () =>
      Effect.gen(function* () {
        const { layer, fetchCalls } = makeDriverLayer({
          fetchResponse: () => Promise.reject(new Error("unexpected probe")),
        });

        const error = yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          return yield* driver.connect(entry, () => Effect.void);
        }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

        expect(error).toBe(transportFailure);
        expect(fetchCalls).toEqual([]);
      }),
    );
  });

  describe("upgrade headers and pre-descriptor validation", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const target = new BearerConnectionTarget({
      environmentId,
      label: "Mac mini",
      connectionId: "dpop-1",
    });
    const entry: ConnectionCatalogEntry = {
      target,
      profile: Option.none(),
      enabled: true,
      alternateRoutes: [],
    };
    const descriptor = (
      overrides?: Partial<ExecutionEnvironmentDescriptor>,
    ): ExecutionEnvironmentDescriptor => ({
      environmentId,
      label: "Mac mini",
      platform: { os: "darwin", arch: "arm64" },
      serverVersion: "1.0.0",
      orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION,
      capabilities: {
        repositoryIdentity: true,
        connectionProbe: true,
        shellThreadFamilies: true,
        shellOlderSettled: true,
        wsAckWindow: 8,
      },
      ...overrides,
    });

    it.effect(
      "retries a 401 header upgrade once by ticket and keeps the host refusal only when the same credential succeeds",
      () =>
        Effect.gen(function* () {
          let refused = false;
          const refusalChanges: Array<boolean> = [];
          const scopesClosed: Array<number> = [];
          let connectAttempt = 0;

          const makePrepared = (): PreparedConnection => ({
            environmentId,
            label: "Mac mini",
            httpBaseUrl: "https://host.example.test",
            socketUrl: refused
              ? "wss://host.example.test/ws?wsTicket=ticket-1"
              : "wss://host.example.test/ws",
            ...(refused ? {} : { socketHeaders: { authorization: "DPoP tok-1", dpop: "proof-1" } }),
            httpAuthorization: {
              _tag: "Dpop",
              accessToken: "tok-1",
              expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
            },
            ...(refused ? { descriptor: descriptor() } : {}),
            target,
          });

          const layer = ConnectionDriver.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ConnectionResolver.ConnectionResolver, {
                  prepare: () => Effect.die("unused"),
                  prepareConnect: () => Effect.sync(makePrepared),
                  prepareForUpdate: () => Effect.die("unused"),
                }),
                Layer.succeed(RpcSession.RpcSessionFactory, {
                  connect: (prepared) =>
                    Effect.gen(function* () {
                      const attempt = ++connectAttempt;
                      yield* Effect.addFinalizer(() =>
                        Effect.sync(() => {
                          scopesClosed.push(attempt);
                        }),
                      );
                      if (prepared.socketHeaders !== undefined) {
                        const err = new ConnectionTransientError({
                          reason: "transport",
                          detail: "Unauthorized",
                          httpStatus: 401,
                        });
                        return {
                          ready: Effect.fail(err),
                          initialConfig: Effect.fail(err),
                        } as unknown as RpcSession.RpcSession;
                      }
                      return {
                        ready: Effect.void,
                        initialConfig: Effect.succeed({ environment: descriptor() }),
                      } as unknown as RpcSession.RpcSession;
                    }),
                }),
                Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                  authorizeBearer: () => Effect.die("unused"),
                  rememberCheckedDescriptor: () => Effect.void,
                  authorizeDpop: () => Effect.die("unused"),
                  authorizeDirectDpop: () => Effect.die("unused"),
                  authorizeDirectDpopHttp: () => Effect.die("unused"),
                  authorizeDpopHttp: () => Effect.die("unused"),
                  renewDpopBeforeExpiry: () => Effect.never,
                  setUpgradeHeadersRefused: (_url, value) =>
                    Effect.sync(() => {
                      refused = value;
                      refusalChanges.push(value);
                    }),
                }),
                FetchHttpClient.layer,
              ),
            ),
          );

          const lease = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer));

          expect(connectAttempt).toBe(2);
          expect(scopesClosed).toEqual([1, 2]);
          expect(refusalChanges).toEqual([true]);
          expect(lease.prepared.socketHeaders).toBeUndefined();
          expect(lease.prepared.descriptor?.environmentId).toBe(environmentId);
        }),
    );

    it.effect(
      "clears host refusal and stops retrying when a 401 header upgrade fails ticket auth as revoked",
      () =>
        Effect.gen(function* () {
          let refused = false;
          const refusalChanges: Array<boolean> = [];
          const revoked = new ConnectionBlockedError({
            reason: "authentication",
            detail: "The environment session was revoked.",
            failureCause: "session_revoked",
            hop: "server",
            via: "direct",
          });

          const layer = ConnectionDriver.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.succeed(ConnectionResolver.ConnectionResolver, {
                  prepare: () => Effect.die("unused"),
                  prepareConnect: () =>
                    refused
                      ? Effect.fail(revoked)
                      : Effect.succeed<PreparedConnection>({
                          environmentId,
                          label: "Mac mini",
                          httpBaseUrl: "https://host.example.test",
                          socketUrl: "wss://host.example.test/ws",
                          socketHeaders: { authorization: "DPoP tok-revoked", dpop: "proof-1" },
                          httpAuthorization: {
                            _tag: "Dpop",
                            accessToken: "tok-revoked",
                            expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                          },
                          target,
                        }),
                  prepareForUpdate: () => Effect.die("unused"),
                }),
                Layer.succeed(RpcSession.RpcSessionFactory, {
                  connect: () => {
                    const err = new ConnectionTransientError({
                      reason: "transport",
                      detail: "Unauthorized",
                      httpStatus: 401,
                    });
                    return Effect.succeed({
                      ready: Effect.fail(err),
                      initialConfig: Effect.fail(err),
                    } as unknown as RpcSession.RpcSession);
                  },
                }),
                Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                  authorizeBearer: () => Effect.die("unused"),
                  rememberCheckedDescriptor: () => Effect.void,
                  authorizeDpop: () => Effect.die("unused"),
                  authorizeDirectDpop: () => Effect.die("unused"),
                  authorizeDirectDpopHttp: () => Effect.die("unused"),
                  authorizeDpopHttp: () => Effect.die("unused"),
                  renewDpopBeforeExpiry: () => Effect.never,
                  setUpgradeHeadersRefused: (_url, value) =>
                    Effect.sync(() => {
                      refused = value;
                      refusalChanges.push(value);
                    }),
                }),
                FetchHttpClient.layer,
              ),
            ),
          );

          const error = yield* Effect.gen(function* () {
            const driver = yield* ConnectionDriver.ConnectionDriver;
            return yield* driver.connect(entry, () => Effect.void);
          }).pipe(Effect.scoped, Effect.provide(layer), Effect.flip);

          expect(error).toBe(revoked);
          expect(refusalChanges).toEqual([true, false]);
        }),
    );

    it.effect(
      "rejects an incompatible protocol on a skipped-descriptor socket via ServerConfig and on HTTP 426",
      () =>
        Effect.gen(function* () {
          const incompatible = new ConnectionBlockedError({
            reason: "unsupported",
            detail: "Update the host.",
          });
          const makeCaseLayer = (mode: "config" | "426") =>
            ConnectionDriver.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(ConnectionResolver.ConnectionResolver, {
                    prepare: () => Effect.fail(incompatible),
                    prepareConnect: () =>
                      Effect.succeed<PreparedConnection>({
                        environmentId,
                        label: "Mac mini",
                        httpBaseUrl: "https://host.example.test",
                        socketUrl: "wss://host.example.test/ws",
                        socketHeaders: { authorization: "DPoP tok-1", dpop: "proof-1" },
                        httpAuthorization: {
                          _tag: "Dpop",
                          accessToken: "tok-1",
                          expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                        },
                        target,
                      }),
                    prepareForUpdate: () => Effect.die("unused"),
                  }),
                  Layer.succeed(RpcSession.RpcSessionFactory, {
                    connect: () => {
                      if (mode === "426") {
                        const err = new ConnectionTransientError({
                          reason: "transport",
                          detail: "Upgrade Required",
                          httpStatus: 426,
                        });
                        return Effect.succeed({
                          ready: Effect.fail(err),
                          initialConfig: Effect.fail(err),
                        } as unknown as RpcSession.RpcSession);
                      }
                      return Effect.succeed({
                        ready: Effect.void,
                        initialConfig: Effect.succeed({
                          environment: descriptor({
                            orchestrationProtocolVersion: ORCHESTRATION_PROTOCOL_VERSION + 1,
                          }),
                        }),
                      } as unknown as RpcSession.RpcSession);
                    },
                  }),
                  Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                    authorizeBearer: () => Effect.die("unused"),
                    rememberCheckedDescriptor: () => Effect.void,
                    authorizeDpop: () => Effect.die("unused"),
                    authorizeDirectDpop: () => Effect.die("unused"),
                    authorizeDirectDpopHttp: () => Effect.die("unused"),
                    authorizeDpopHttp: () => Effect.die("unused"),
                    renewDpopBeforeExpiry: () => Effect.never,
                  }),
                  FetchHttpClient.layer,
                ),
              ),
            );

          for (const mode of ["config", "426"] as const) {
            const error = yield* Effect.gen(function* () {
              const driver = yield* ConnectionDriver.ConnectionDriver;
              return yield* driver.connect(entry, () => Effect.void);
            }).pipe(Effect.scoped, Effect.provide(makeCaseLayer(mode)), Effect.flip);
            expect(error).toMatchObject({
              _tag: "ConnectionBlockedError",
              reason: "unsupported",
            });
          }
        }),
    );

    it.effect("evicts a stale cached relay token and retries once on a fresh endpoint", () =>
      Effect.gen(function* () {
        const evicted: Array<string> = [];
        let attempt = 0;

        const layer = ConnectionDriver.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ConnectionResolver.ConnectionResolver, {
                prepare: () => Effect.die("unused"),
                prepareConnect: () =>
                  Effect.sync((): PreparedConnection => {
                    attempt += 1;
                    return attempt === 1
                      ? {
                          environmentId,
                          label: "Mac mini",
                          httpBaseUrl: "https://stale-tunnel.example.test",
                          socketUrl: "wss://stale-tunnel.example.test/ws",
                          socketHeaders: { authorization: "DPoP stale-tok", dpop: "proof-1" },
                          httpAuthorization: {
                            _tag: "Dpop",
                            accessToken: "stale-tok",
                            expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                          },
                          fromCachedRelayToken: true,
                          target,
                        }
                      : {
                          environmentId,
                          label: "Mac mini",
                          httpBaseUrl: "https://fresh-tunnel.example.test",
                          socketUrl: "wss://fresh-tunnel.example.test/ws",
                          socketHeaders: { authorization: "DPoP fresh-tok", dpop: "proof-2" },
                          httpAuthorization: {
                            _tag: "Dpop",
                            accessToken: "fresh-tok",
                            expiresAtEpochMs: Number.MAX_SAFE_INTEGER,
                          },
                          descriptor: descriptor(),
                          target,
                        };
                  }),
                prepareForUpdate: () => Effect.die("unused"),
              }),
              Layer.succeed(RpcSession.RpcSessionFactory, {
                connect: (prepared) => {
                  if (prepared.fromCachedRelayToken) {
                    const err = new ConnectionTransientError({
                      reason: "transport",
                      detail: "Bad Gateway",
                      httpStatus: 502,
                    });
                    return Effect.succeed({
                      ready: Effect.fail(err),
                      initialConfig: Effect.fail(err),
                    } as unknown as RpcSession.RpcSession);
                  }
                  return Effect.succeed({
                    ready: Effect.void,
                    initialConfig: Effect.succeed({ environment: descriptor() }),
                  } as unknown as RpcSession.RpcSession);
                },
              }),
              Layer.succeed(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization, {
                authorizeBearer: () => Effect.die("unused"),
                rememberCheckedDescriptor: () => Effect.void,
                authorizeDpop: () => Effect.die("unused"),
                authorizeDirectDpop: () => Effect.die("unused"),
                authorizeDirectDpopHttp: () => Effect.die("unused"),
                authorizeDpopHttp: () => Effect.die("unused"),
                renewDpopBeforeExpiry: () => Effect.never,
                evictCachedDpopToken: (_id, token) =>
                  Effect.sync(() => {
                    evicted.push(token);
                  }),
              }),
              FetchHttpClient.layer,
            ),
          ),
        );

        const lease = yield* Effect.gen(function* () {
          const driver = yield* ConnectionDriver.ConnectionDriver;
          return yield* driver.connect(entry, () => Effect.void);
        }).pipe(Effect.scoped, Effect.provide(layer));

        expect(evicted).toEqual(["stale-tok"]);
        expect(lease.prepared.httpBaseUrl).toBe("https://fresh-tunnel.example.test");
      }),
    );
  });
});
