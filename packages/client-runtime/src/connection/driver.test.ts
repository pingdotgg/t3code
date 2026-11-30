import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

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
import { connectionRouteId } from "./routes.ts";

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

  it.effect.each([
    { name: "timed out", failure: new ConnectionTransientError({ reason: "timeout", detail: "" }) },
    {
      name: "was refused a connection",
      failure: new ConnectionTransientError({ reason: "network", detail: "" }),
      answered: true,
    },
    {
      name: "lost its socket",
      failure: new ConnectionTransientError({ reason: "transport", detail: "" }),
      answered: true,
    },
    {
      name: "got a status",
      failure: new ConnectionTransientError({ reason: "timeout", detail: "", httpStatus: 504 }),
      answered: true,
    },
    {
      name: "was refused sign-in",
      failure: new ConnectionBlockedError({ reason: "authentication", detail: "" }),
      answered: true,
    },
  ])("reports whether a route that $name answered", ({ failure, answered = false }) =>
    Effect.gen(function* () {
      const reports: Array<readonly [string, boolean]> = [];
      yield* ConnectionDriver.connectOverRoutes(
        { target: ENTRY.target, profile: Option.none(), enabled: true },
        () => Effect.succeed<ConnectionDriver.RouteCheck>("unchecked"),
        () => Effect.fail(failure),
        {
          reportAnswer: (route, answered) =>
            Effect.sync(() => reports.push([route.target.label, answered])),
        },
      ).pipe(Effect.scoped, Effect.flip);

      expect(reports).toEqual([[ENTRY.target.label, answered]]);
    }),
  );

  describe("route answers", () => {
    const first = connectionRouteId(ENTRY.target);
    const second = connectionRouteId(ENTRY.alternateRoutes![0]!.target);
    const unanswered = () => new ConnectionTransientError({ reason: "timeout", detail: "" });
    const run = (input: {
      readonly firstReached: boolean;
      readonly second: "connects" | "unanswered" | "refused";
      readonly skipRouteIds?: ReadonlySet<string>;
    }) =>
      Effect.gen(function* () {
        const checked: Array<string> = [];
        const reports: Array<readonly [string, boolean]> = [];
        yield* ConnectionDriver.connectOverRoutes(
          ENTRY,
          (route, reportReached) => {
            const id = connectionRouteId(route.target);
            checked.push(id);
            return id === first
              ? reportReached(input.firstReached).pipe(Effect.as("silent" as const))
              : Effect.succeed("unchecked" as const);
          },
          (route) =>
            connectionRouteId(route.target) === second && input.second === "connects"
              ? Effect.succeed({
                  prepared: { target: route.target } as PreparedConnection,
                  session: {} as RpcSession.RpcSession,
                })
              : Effect.fail(
                  connectionRouteId(route.target) === second && input.second === "refused"
                    ? new ConnectionBlockedError({ reason: "authentication", detail: "" })
                    : unanswered(),
                ),
          {
            ...(input.skipRouteIds === undefined ? {} : { skipRouteIds: input.skipRouteIds }),
            reportAnswer: (route, answered) =>
              Effect.sync(() => reports.push([connectionRouteId(route.target), answered])),
          },
        ).pipe(Effect.scoped, Effect.exit);
        return { checked, reports };
      });

    it.effect("reports a check that got no answer even when another route connects", () =>
      Effect.gen(function* () {
        expect((yield* run({ firstReached: false, second: "connects" })).reports).toEqual([
          [first, false],
          [second, true],
        ]);
      }),
    );

    it.effect("reports a silent route's check and its later connect as separate misses", () =>
      Effect.gen(function* () {
        // The refusal keeps the attempt going, so the silent route is tried too.
        expect((yield* run({ firstReached: false, second: "refused" })).reports).toEqual([
          [first, false],
          [second, true],
          [first, false],
        ]);
      }),
    );

    it.effect("counts a check that got an error status as an answer", () =>
      Effect.gen(function* () {
        expect((yield* run({ firstReached: true, second: "unanswered" })).reports).toEqual([
          [first, true],
          [second, false],
        ]);
      }),
    );

    it.effect("neither checks nor reports a route it is told to skip", () =>
      Effect.gen(function* () {
        expect(
          yield* run({ firstReached: false, second: "unanswered", skipRouteIds: new Set([first]) }),
        ).toEqual({ checked: [], reports: [[second, false]] });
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
