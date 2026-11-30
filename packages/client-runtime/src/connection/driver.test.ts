import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import * as RpcSession from "../rpc/session.ts";
import {
  BearerConnectionProfile,
  type ConnectionCatalogEntry,
  type ConnectionRoute,
} from "./catalog.ts";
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
  it.effect("reports preparing before each route it prepares", () =>
    Effect.gen(function* () {
      const stages = yield* Ref.make<ReadonlyArray<string>>([]);
      const driver = yield* ConnectionDriver.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(ConnectionResolver.ConnectionResolver)({
              prepare: (entry) =>
                Effect.succeed({
                  environmentId: entry.target.environmentId,
                  label: entry.target.label,
                  httpBaseUrl: "http://127.0.0.1:1",
                  socketUrl: "ws://127.0.0.1:1/ws",
                  httpAuthorization: null,
                  target: entry.target,
                } satisfies PreparedConnection),
            }),
            Layer.mock(RpcSession.RpcSessionFactory)({
              connect: () =>
                Effect.fail(
                  new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
                ),
            }),
            Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({}),
            // SSH routes have no HTTP check, so the driver never sends a request.
            FetchHttpClient.layer,
          ),
        ),
      );

      yield* driver
        .connect(ENTRY, (progress) => Ref.update(stages, (all) => [...all, progress.stage]))
        .pipe(Effect.scoped, Effect.flip);

      expect(yield* Ref.get(stages)).toEqual([
        "preparing",
        "preparing",
        "opening",
        "preparing",
        "opening",
      ]);
    }),
  );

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

  it.effect(
    "preserves priority across already-answered late routes and drains after a late failure",
    () =>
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
        ).pipe(Effect.scoped, Effect.forkChild);

        yield* TestClock.adjust("800 millis");

        const exit = fiber.pollUnsafe();
        expect(exit && Exit.isSuccess(exit) ? exit.value.prepared : undefined).toBe(
          connection.prepared,
        );
        expect(attempted).toEqual(["relay", "first-late", "second-late"]);
      }),
  );

  it.effect.each([
    {
      name: "an unchecked route has a version mismatch",
      outdatedCheck: "unchecked",
      priorTransient: false,
    },
    {
      name: "a silent route has a version mismatch",
      outdatedCheck: "silent",
      priorTransient: false,
    },
    {
      name: "a transient failure precedes a version mismatch",
      outdatedCheck: "unchecked",
      priorTransient: true,
    },
  ] as const)("tries a silent compatible route after $name", ({ outdatedCheck, priorTransient }) =>
    Effect.gen(function* () {
      const alternate = ENTRY.alternateRoutes![0]!;
      const connection = {
        prepared: { target: alternate.target } as PreparedConnection,
        session: {} as RpcSession.RpcSession,
      };
      const unreachable = { target: sshTarget("ssh-unreachable"), profile: Option.none() };
      const outdated = new ConnectionBlockedError({
        reason: "unsupported",
        detail: "Update required.",
      });
      const lease = yield* ConnectionDriver.connectOverRoutes(
        priorTransient ? { ...ENTRY, ...unreachable, alternateRoutes: [ENTRY, alternate] } : ENTRY,
        (route) =>
          Effect.succeed<ConnectionDriver.RouteCheck>(
            route.target === ENTRY.target
              ? outdatedCheck
              : route.target === alternate.target
                ? "silent"
                : "unchecked",
          ),
        (route) => {
          if (route.target === ENTRY.target) return Effect.fail(outdated);
          if (route.target === alternate.target) return Effect.succeed(connection);
          return Effect.fail(
            new ConnectionTransientError({ reason: "transport", detail: "Socket closed." }),
          );
        },
      ).pipe(Effect.scoped);

      expect(lease.prepared).toBe(connection.prepared);
    }),
  );

  describe("version mismatch diagnosis", () => {
    const outdated = new ConnectionBlockedError({
      reason: "unsupported",
      detail: "Update required.",
    });
    const transport = new ConnectionTransientError({
      reason: "transport",
      detail: "Socket closed.",
    });
    const refused = new ConnectionBlockedError({
      reason: "authentication",
      hop: "server",
      detail: "Session token revoked.",
    });

    it.effect.each([
      { check: "answered", failure: transport, expected: transport },
      { check: "answered", failure: refused, expected: refused },
      { check: "silent", failure: transport, expected: outdated },
      { check: "unchecked", failure: transport, expected: outdated },
      { check: "answered", failure: outdated, expected: outdated },
    ] as const)(
      "diagnoses $failure.reason from a $check preferred route",
      ({ check, failure, expected }) =>
        Effect.gen(function* () {
          const error = yield* ConnectionDriver.connectOverRoutes(
            ENTRY,
            (route) =>
              Effect.succeed<ConnectionDriver.RouteCheck>(
                route.target === ENTRY.target ? check : "answered",
              ),
            (route) => Effect.fail(route.target === ENTRY.target ? failure : outdated),
          ).pipe(Effect.scoped, Effect.flip);

          expect(error).toBe(expected);
        }),
    );

    it.effect("keeps retrying when a silent route prepares and its session fails to start", () =>
      Effect.gen(function* () {
        const { environmentId, label } = ENTRY.target;
        const connectionId = "preferred";
        const httpBaseUrl = "https://preferred.example.test";
        const wsBaseUrl = "wss://preferred.example.test";
        const target = new BearerConnectionTarget({ environmentId, label, connectionId });
        const profile = Option.some(
          new BearerConnectionProfile({
            environmentId,
            label,
            connectionId,
            httpBaseUrl,
            wsBaseUrl,
          }),
        );
        const driver = yield* ConnectionDriver.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(ConnectionResolver.ConnectionResolver)({
                prepare: (entry) =>
                  entry.target === target
                    ? Effect.succeed({
                        environmentId,
                        label,
                        target,
                        httpBaseUrl,
                        socketUrl: `${wsBaseUrl}/ws`,
                        httpAuthorization: null,
                      })
                    : Effect.fail(outdated),
              }),
              Layer.mock(RpcSession.RpcSessionFactory)({
                connect: () =>
                  Effect.succeed({
                    client: {} as RpcSession.RpcSession["client"],
                    initialConfig: Effect.never,
                    subscribeServerConfig: () => Stream.never,
                    ready: Effect.fail(transport),
                    probe: Effect.void,
                    inboundFrames: Effect.succeed(0),
                    awaitingReply: Effect.succeed(false),
                    closed: Effect.never,
                  } satisfies RpcSession.RpcSession),
              }),
              Layer.mock(RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization)({
                rememberCheckedDescriptor: () => Effect.void,
              }),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(request, new Response(null, { status: 503 })),
                  ),
                ),
              ),
            ),
          ),
        );
        const error = yield* driver
          .connect({ target, profile, enabled: true, alternateRoutes: [ENTRY] }, () => Effect.void)
          .pipe(Effect.scoped, Effect.flip);

        expect(error).toBe(transport);
      }),
    );

    const silent = { target: sshTarget("silent"), profile: Option.none() };
    const checkWithSilentFallback = (
      route: ConnectionRoute,
    ): Effect.Effect<ConnectionDriver.RouteCheck> =>
      Effect.succeed(route.target === silent.target ? "silent" : "answered");

    it.effect(
      "connects through a silent fallback after a retryable failure and a version mismatch",
      () =>
        Effect.gen(function* () {
          const connection = {
            prepared: { target: silent.target } as PreparedConnection,
            session: {} as RpcSession.RpcSession,
          };
          const lease = yield* ConnectionDriver.connectOverRoutes(
            { ...ENTRY, alternateRoutes: [...ENTRY.alternateRoutes!, silent] },
            checkWithSilentFallback,
            (route) => {
              if (route.target === silent.target) return Effect.succeed(connection);
              return Effect.fail(route.target === ENTRY.target ? transport : outdated);
            },
          ).pipe(Effect.scoped);

          expect(lease.prepared).toBe(connection.prepared);
        }),
    );

    it.effect.each([
      { reason: "endpoint-unavailable", failureCause: "tunnel_pending" },
      { reason: "endpoint-unavailable", failureCause: "approval_pending" },
      { reason: "approval-pending" },
      { reason: "session-pending" },
    ] as const)("keeps retrying a pending T3 Connect route (%j)", (pending) =>
      Effect.gen(function* () {
        const { environmentId, label } = ENTRY.target;
        const relay = {
          target: new RelayConnectionTarget({ environmentId, label }),
          profile: Option.none(),
        };
        const retry = new ConnectionTransientError({ ...pending, detail: "Connection pending." });
        const error = yield* ConnectionDriver.connectOverRoutes(
          { ...ENTRY, alternateRoutes: [relay] },
          (route) =>
            Effect.succeed<ConnectionDriver.RouteCheck>(
              route.target === relay.target ? "unchecked" : "answered",
            ),
          (route) => Effect.fail(route.target === relay.target ? retry : outdated),
        ).pipe(Effect.scoped, Effect.flip);

        expect(error).toBe(retry);
      }),
    );

    it.effect.each([false, true])(
      "preserves the credential refusal with version mismatch %s",
      (hasMismatch) =>
        Effect.gen(function* () {
          const error = yield* ConnectionDriver.connectOverRoutes(
            {
              ...ENTRY,
              alternateRoutes: hasMismatch ? [...ENTRY.alternateRoutes!, silent] : [silent],
            },
            checkWithSilentFallback,
            (route, confirmCompatibility) => {
              if (route.target === silent.target) {
                confirmCompatibility();
                return Effect.fail(transport);
              }
              return Effect.fail(route.target === ENTRY.target ? refused : outdated);
            },
          ).pipe(Effect.scoped, Effect.flip);

          expect(error).toBe(refused);
        }),
    );
  });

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
    const unlinkedRelay = {
      ...relay,
      failure: new ConnectionBlockedError({
        reason: "permission",
        hop: "relay",
        failureCause: "not_linked",
        detail: "The host is not linked to T3 Connect.",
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
    const refused = {
      target: new BearerConnectionTarget({ ...environment, connectionId: "refused" }),
      profile: Option.none(),
      failure: new ConnectionBlockedError({
        reason: "authentication",
        hop: "server",
        detail: "Session token revoked.",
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
      {
        name: "allows retries when the relay refuses for another reason",
        primary: unreachable,
        alternates: [unlinkedRelay],
        expected: unreachable.failure,
      },
      {
        name: "keeps a direct route's host refusal when a second direct route is unreachable",
        primary: refused,
        alternates: [unreachable, relay],
        expected: refused.failure,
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
});
