import { createCommandPermissions } from "./commandPermissions.ts";
import { RpcPermissionGuard } from "../rpc/client.ts";
import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  AuthSourceControlWriteScope,
  ProjectId,
  PullRequestOperationError,
  SourceControlProviderKind,
  WS_METHODS,
  type AuthSessionState,
  type PullRequestListInput,
  type PullRequestListEntry,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  ConnectionTransientError,
  PrimaryConnectionTarget,
  SshConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import { SshConnectionProfile, type ConnectionCatalogEntry } from "../connection/catalog.ts";
import * as ConnectionProfileStore from "../connection/profileStore.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  applyPullRequestSummaryEdits,
  createLinkedPullRequestSummaryAtomFamily,
  createPullRequestEnvironmentAtoms,
  createPullRequestStackAtomFamily,
  editHeldPullRequestListEntries,
  heldPullRequestListEntriesAtom,
  pullRequestHostAnswer,
  pullRequestPendingEditsAtom,
  pullRequestPendingEditsFor,
} from "./pullRequests.ts";
import * as PullRequestDiffLoader from "./pullRequestDiffHttp.ts";
import * as PullRequestRefreshes from "./pullRequestRefreshes.ts";
import { executeAtomQuery, queryPersistenceKey } from "./runtime.ts";
import { EnvironmentQueryStore } from "./queryPersistence.ts";
import { createPullRequestRouter } from "./pullRequestRouting.ts";
import { PullRequestRoutingPermissions } from "../connection/pullRequestRoutingPermissions.ts";

const trustedRouting = {
  get: () => Effect.succeed("read-write" as const),
  changes: Stream.empty,
  set: () => Effect.void,
  forget: () => Effect.void,
};

class MutationRefused extends Schema.TaggedError<MutationRefused>()("MutationRefused", {}) {}

it.effect.each([
  "prefers the local environment with the same github account",
  "falls back before mutation when the local account differs",
  "never retries an ambiguous mutation failure",
  "returns a fast local source read without checking alternate identities",
  "keeps single-environment requests free of identity lookups",
  "keeps a local origin ahead of another local environment",
  "keeps mutations on an old origin server without retrying them",
  "skips an old alternate server before dispatching a mutation",
  "returns a successful mutation when source invalidation stalls",
  "does not dispatch after routing permission is revoked during the probe",
  "keeps mutations on the origin when the alternate is disabled",
  "does not dispatch after the alternate is disabled during the probe",
  "preserves a local source account rejection when alternate accounts differ",
] as const)("%s", (scenario) =>
  Effect.gen(function* () {
    const stalls = scenario === "returns a successful mutation when source invalidation stalls";
    const invalidationStalled = yield* Deferred.make<void>();
    const calls: string[] = [];
    const inputs: unknown[] = [];
    let trusted = true;
    let disableAlternate = Effect.void;
    const switchedAccount =
      scenario === "preserves a local source account rejection when alternate accounts differ";
    const mismatch =
      scenario === "falls back before mutation when the local account differs" || switchedAccount;
    const ambiguous = scenario === "never retries an ambiguous mutation failure";
    const reading =
      scenario === "returns a fast local source read without checking alternate identities";
    const single = scenario === "keeps single-environment requests free of identity lookups";
    const localOrigin =
      scenario === "keeps a local origin ahead of another local environment" ||
      switchedAccount ||
      reading;
    const oldOrigin = scenario === "keeps mutations on an old origin server without retrying them";
    const oldAlternate = scenario === "skips an old alternate server before dispatching a mutation";
    const failure = new PullRequestOperationError({
      operation: switchedAccount ? "routeIdentity" : "runAction",
      detail: "connection lost after dispatch",
    });
    const clientFor = (local: boolean) => {
      const name = local ? "local" : "origin";
      return {
        [local ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting]: (
          input: unknown,
        ) =>
          Effect.gen(function* () {
            if (local) expect(input).toEqual({ host: "github.com" });
            calls.push(`${name}:identity`);
            if (
              local &&
              scenario === "does not dispatch after the alternate is disabled during the probe"
            )
              yield* disableAlternate;
            if (
              local &&
              scenario === "does not dispatch after routing permission is revoked during the probe"
            )
              trusted = false;
            if ((!local && oldOrigin) || (local && oldAlternate)) {
              return yield* Effect.die(`Unknown request tag: ${WS_METHODS.pullRequestsRouting}`);
            }
            return {
              host: "github.com",
              provider: "github",
              viewer: "maria-rcks",
              accountId: local && mismatch ? "456" : "123",
            };
          }),
        [WS_METHODS.pullRequestsRunAction]: (input: unknown) =>
          Effect.gen(function* () {
            calls.push(`${name}:mutation`);
            inputs.push(input);
            if (
              !local &&
              switchedAccount &&
              (input as { expectedAccountId?: string }).expectedAccountId === "123"
            )
              return yield* failure;
            if (local && ambiguous) return yield* failure;
          }),
        [WS_METHODS.pullRequestsSummary]: (input: { allowStale?: boolean }) =>
          Effect.gen(function* () {
            calls.push(`${name}:read`);
            expect(input.allowStale).toBe(false);
            if (local) return yield* failure;
            return null;
          }),
        [WS_METHODS.pullRequestsInvalidate]: () =>
          Effect.gen(function* () {
            calls.push(`${name}:invalidate`);
            if (!local && stalls) {
              yield* Deferred.succeed(invalidationStalled, undefined);
              return yield* Effect.never;
            }
          }),
      } as unknown as WsRpcProtocolClient;
    };
    const { environmentRegistry, supervisor } = yield* makeTestRuntime(
      clientFor(false),
      single ? undefined : clientFor(true),
      localOrigin,
    );
    disableAlternate = SubscriptionRef.update(
      environmentRegistry.entries,
      (entries) =>
        new Map(
          [...entries].map(([id, entry]) => [
            id,
            id === TARGET.environmentId ? entry : { ...entry, enabled: false },
          ]),
        ),
    );
    const disabled = scenario === "keeps mutations on the origin when the alternate is disabled";
    const disabledDuringProbe =
      scenario === "does not dispatch after the alternate is disabled during the probe";
    if (disabled) yield* disableAlternate;
    const input = {
      projectId: ProjectId.make("project-1"),
      host: "github.com",
      repository: "acme/web",
      number: 7,
      action: "merge" as const,
    };
    const route = createPullRequestRouter();
    const routed = (
      reading
        ? route(WS_METHODS.pullRequestsSummary, input)
        : route(WS_METHODS.pullRequestsRunAction, input)
    ).pipe(
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
      Effect.provideService(PullRequestRoutingPermissions, {
        ...trustedRouting,
        get: () => Effect.succeed(trusted ? "read-write" : "off"),
      }),
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      Effect.result,
    );
    const result = stalls
      ? yield* Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(routed);
          yield* Deferred.await(invalidationStalled);
          yield* TestClock.adjust("1 second");
          return yield* Fiber.join(fiber);
        })
      : yield* routed;

    if (switchedAccount) {
      expect(result).toMatchObject({ _tag: "Failure", failure });
      expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual(["origin:mutation"]);
      expect(inputs).toEqual([{ ...input, expectedAccountId: "123" }]);
    } else if (ambiguous) {
      expect(result).toMatchObject({ _tag: "Failure", failure });
      expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual(["local:mutation"]);
    } else {
      expect(result._tag).toBe("Success");
      if (single || disabled) {
        expect(calls.filter((call) => !call.endsWith(":invalidate"))).toEqual(["origin:mutation"]);
      } else if (reading) expect(calls).toEqual(["origin:read"]);
      else if (
        mismatch ||
        localOrigin ||
        oldOrigin ||
        oldAlternate ||
        !trusted ||
        disabledDuringProbe
      )
        expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual(["origin:mutation"]);
      else {
        expect(calls.filter((call) => call.endsWith(":mutation"))).toEqual(["local:mutation"]);
        expect(calls).toContain("origin:invalidate");
        expect(inputs).toEqual([{ ...input, expectedAccountId: "123" }]);
      }
    }
  }),
);

it.effect.each([
  { probe: "origin", cancelled: "first" },
  { probe: "origin", cancelled: "waiter" },
  { probe: "alternate", cancelled: "first" },
  { probe: "alternate", cancelled: "waiter" },
] as const)(
  "preserves a shared $probe probe's other reader when the $cancelled cancels",
  ({ probe, cancelled }) =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let probes = 0;
      const clientFor = (local: boolean) =>
        ({
          [local ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting]: () =>
            Effect.gen(function* () {
              if (local === (probe === "alternate")) {
                probes++;
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(release);
              }
              return {
                host: "github.com",
                provider: "github",
                viewer: "maria",
                accountId: "123",
              };
            }),
          [WS_METHODS.pullRequestsSummary]: () => Effect.succeed(null),
        }) as unknown as WsRpcProtocolClient;
      const { environmentRegistry, supervisor } = yield* makeTestRuntime(
        clientFor(false),
        clientFor(true),
      );
      const read = () =>
        createPullRequestRouter()(WS_METHODS.pullRequestsSummary, {
          projectId: ProjectId.make("project-1"),
          repository: "acme/web",
          number: 7,
        }).pipe(
          Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
          Effect.provideService(PullRequestRoutingPermissions, trustedRouting),
        );
      const first = yield* read().pipe(Effect.forkChild);
      yield* Deferred.await(started);
      const waiter = yield* read().pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      yield* Fiber.interrupt(cancelled === "first" ? first : waiter);
      yield* Deferred.succeed(release, undefined);
      expect(yield* Fiber.join(cancelled === "first" ? waiter : first)).toBeNull();
      expect(probes).toBe(cancelled === "first" ? 2 : 1);
      yield* read();
      expect(probes).toBe(cancelled === "first" ? 3 : 2);
    }),
);

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client: {
      ...client,
      [WS_METHODS.pullRequestsInvalidate]:
        client[WS_METHODS.pullRequestsInvalidate] ?? (() => Effect.void),
    },
    initialConfig: client[WS_METHODS.serverGetConfig]?.({}).pipe(Effect.orDie) ?? Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    awaitingReply: Effect.succeed(false),
    closed: Effect.never,
  };
}

const makeTestRuntime = Effect.fn("makeTestRuntime")(function* (
  client: WsRpcProtocolClient,
  localClient?: WsRpcProtocolClient,
  localOrigin = false,
  onAnswer: Parameters<typeof createPullRequestEnvironmentAtoms>[1] = {},
  queryStore: typeof EnvironmentQueryStore.Service = null,
  diffLoader: PullRequestDiffLoader.PullRequestDiffLoader["Service"] = {
    load: () => Effect.die("unused"),
  },
) {
  const originTarget = localOrigin
    ? new PrimaryConnectionTarget({
        ...TARGET,
        httpBaseUrl: "http://localhost:3774",
        wsBaseUrl: "ws://localhost:3774",
      })
    : TARGET;
  const connectionState: SupervisorConnectionState = {
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: originTarget,
    state: yield* SubscriptionRef.make(connectionState),
    session: yield* SubscriptionRef.make(Option.some(session(client))),
    prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const localTarget = new PrimaryConnectionTarget({
    environmentId: EnvironmentId.make("local-environment"),
    label: "Local environment",
    httpBaseUrl: "http://localhost:3773",
    wsBaseUrl: "ws://localhost:3773",
  });
  const localSupervisor = {
    ...supervisor,
    target: localTarget,
    session: yield* SubscriptionRef.make(Option.some(session(localClient ?? client))),
  };
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    entries: yield* SubscriptionRef.make<ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>>(
      new Map([
        [
          originTarget.environmentId,
          { target: originTarget, profile: Option.none(), enabled: true },
        ],
        ...(localClient === undefined
          ? []
          : [
              [
                localTarget.environmentId,
                { target: localTarget, profile: Option.none(), enabled: true },
              ] as const,
            ]),
      ]),
    ),
    run: (environmentId, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        environmentId === localTarget.environmentId ? localSupervisor : supervisor,
      ),
    runStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
    followStream: (_environmentId, stream) =>
      Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    PullRequestRefreshes.layer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
          Layer.succeed(PullRequestDiffLoader.PullRequestDiffLoader, diffLoader),
          Layer.succeed(EnvironmentQueryStore, queryStore),
        ),
      ),
    ),
  );
  const atoms = createPullRequestEnvironmentAtoms(runtime, onAnswer);
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  return { runtime, atoms, registry, environmentRegistry, supervisor, localSupervisor };
});

it.effect.each([
  "default",
  "origin-off",
  "destination-off",
  "read-only",
  "destination-disabled",
  "destination-unsupported",
] as const)(
  "preserves source requests when routing to another environment is blocked by %s",
  (permission) =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const failure = new PullRequestOperationError({
        operation: "summary",
        detail: "source failed",
      });
      const client = {
        [WS_METHODS.pullRequestsSummary]: (input: { allowStale?: boolean }) =>
          Effect.suspend(() => {
            calls.push("source-read");
            expect(input.allowStale).toBeUndefined();
            return Effect.fail(failure);
          }),
        [WS_METHODS.pullRequestsRunAction]: () =>
          Effect.sync(() => {
            calls.push("source-write");
          }),
      } as unknown as WsRpcProtocolClient;
      const alternate = {
        [WS_METHODS.pullRequestsRoutingIdentity]: () =>
          Effect.die("untrusted environment was contacted"),
      } as unknown as WsRpcProtocolClient;
      const { environmentRegistry, supervisor, localSupervisor } = yield* makeTestRuntime(
        client,
        alternate,
      );
      if (permission === "destination-disabled" || permission === "destination-unsupported") {
        yield* SubscriptionRef.update(
          environmentRegistry.entries,
          (entries) =>
            new Map(
              [...entries].map(([id, entry]) => [
                id,
                id === TARGET.environmentId
                  ? entry
                  : {
                      ...entry,
                      enabled: permission !== "destination-disabled",
                      ...(permission === "destination-unsupported"
                        ? { unsupportedReason: "Protocol version mismatch" }
                        : {}),
                    },
              ]),
            ),
        );
        yield* SubscriptionRef.set(localSupervisor.session, Option.none());
      }
      const ref = {
        projectId: ProjectId.make("project-1"),
        repository: "private/repo",
        number: 7,
      };
      const request = Effect.gen(function* () {
        const route = createPullRequestRouter();
        if (permission !== "read-only")
          yield* route(WS_METHODS.pullRequestsSummary, ref).pipe(Effect.flip);
        yield* route(WS_METHODS.pullRequestsRunAction, { ...ref, action: "merge" });
      }).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
      );
      yield* permission === "default"
        ? request
        : request.pipe(
            Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
            Effect.provideService(PullRequestRoutingPermissions, {
              ...trustedRouting,
              get: (entry) =>
                Effect.succeed(
                  permission === "read-only"
                    ? "read"
                    : permission === "destination-disabled" ||
                        permission === "destination-unsupported"
                      ? "read-write"
                      : (entry.target.environmentId === TARGET.environmentId) ===
                          (permission === "origin-off")
                        ? "off"
                        : "read-write",
                ),
            }),
          );
      expect(calls).toEqual(
        permission === "read-only" ? ["source-write"] : ["source-read", "source-write"],
      );
    }),
);

it.effect.each(
  (["origin", "destination"] as const).flatMap((side) =>
    (["matching", "changed", "missing", "unavailable", "failed"] as const).map((stored) => ({
      side,
      stored,
    })),
  ),
)("checks the current $side SSH profile before routing with $stored storage", ({ side, stored }) =>
  Effect.gen(function* () {
    const calls: string[] = [];
    const identity = {
      host: "github.com",
      provider: "github",
      viewer: "maria",
      accountId: "123",
    };
    const client = {
      [WS_METHODS.pullRequestsRouting]: () =>
        Effect.sync(() => {
          calls.push("source-probe");
          return identity;
        }),
      [WS_METHODS.pullRequestsRunAction]: (input: { expectedAccountId?: string }) =>
        Effect.gen(function* () {
          if (input.expectedAccountId !== undefined) {
            return yield* new PullRequestOperationError({
              operation: "routeIdentity",
              detail: "Source guard refused.",
            });
          }
          calls.push("source-write");
        }),
      [WS_METHODS.pullRequestsInvalidate]: () => Effect.void,
    } as unknown as WsRpcProtocolClient;
    const alternate = {
      [WS_METHODS.pullRequestsRoutingIdentity]: () =>
        Effect.sync(() => {
          calls.push("alternate-probe");
          return identity;
        }),
      [WS_METHODS.pullRequestsRunAction]: () =>
        Effect.sync(() => {
          calls.push("alternate-write");
        }),
      [WS_METHODS.pullRequestsInvalidate]: () => Effect.void,
    } as unknown as WsRpcProtocolClient;
    const { environmentRegistry, supervisor } = yield* makeTestRuntime(client, alternate);
    const environmentId =
      side === "origin" ? TARGET.environmentId : EnvironmentId.make("local-environment");
    const profile = new SshConnectionProfile({
      connectionId: "ssh-1",
      environmentId,
      label: "SSH",
      target: { alias: "work", hostname: "work.example.test", username: "maria", port: 22 },
    });
    yield* SubscriptionRef.update(environmentRegistry.entries, (entries) =>
      new Map(entries).set(environmentId, {
        target: new SshConnectionTarget({
          environmentId,
          connectionId: profile.connectionId,
          label: "SSH",
        }),
        profile: Option.some(profile),
        enabled: true,
      }),
    );
    const read = Effect.suspend(() =>
      stored === "failed"
        ? Effect.fail(
            new ConnectionTransientError({
              reason: "remote-unavailable",
              detail: "Profile storage unavailable.",
            }),
          )
        : Effect.succeed(
            stored === "missing"
              ? Option.none()
              : Option.some(
                  stored === "changed"
                    ? new SshConnectionProfile({
                        ...profile,
                        target: { ...profile.target, hostname: "replacement.example.test" },
                      })
                    : profile,
                ),
          ),
    );
    const route = createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, {
      projectId: ProjectId.make("project-1"),
      repository: "private/repo",
      number: 7,
      action: "merge",
    }).pipe(
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      Effect.provideService(PullRequestRoutingPermissions, trustedRouting),
      Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
    );
    yield* stored === "unavailable"
      ? route
      : route.pipe(
          Effect.provideService(ConnectionProfileStore.ConnectionProfileStore, {
            get: () => read,
            put: () => Effect.die("unused"),
            remove: () => Effect.die("unused"),
          }),
        );
    expect(calls).toEqual(
      stored === "matching"
        ? ["source-probe", "alternate-probe", "alternate-write"]
        : ["source-write"],
    );
  }),
);

it.effect.each([true])(
  "keeps source workspace metadata and reports draft %s when an alternate answers a detail read",
  (isDraft) =>
    Effect.gen(function* () {
      const noted = yield* Deferred.make<unknown>();
      const clientFor = (local: boolean) =>
        ({
          [local ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting]: () =>
            Effect.succeed({
              host: "github.com",
              provider: "github",
              viewer: "maria-rcks",
              accountId: "123",
              projectTitle: local ? "local project" : "source project",
              workspaceRoot: local ? "/Users/local/repo" : "/srv/source/repo",
            }),
          [WS_METHODS.pullRequestsDetail]: () =>
            local
              ? Effect.succeed({
                  projectId: "local-project",
                  projectTitle: "local project",
                  workspaceRoot: "/Users/local/repo",
                  title: "github title",
                  state: "closed",
                  ...(isDraft === undefined ? {} : { isDraft }),
                  updatedAt: "2026-10-10T01:52:36Z",
                })
              : Effect.never,
          [WS_METHODS.pullRequestsReportState]: (input: unknown) =>
            Deferred.succeed(noted, input).pipe(Effect.asVoid),
        }) as unknown as WsRpcProtocolClient;
      const { environmentRegistry, supervisor } = yield* makeTestRuntime(
        clientFor(false),
        clientFor(true),
      );
      const result = yield* createPullRequestRouter()(WS_METHODS.pullRequestsDetail, {
        projectId: ProjectId.make("project-1"),
        repository: "acme/web",
        number: 7,
      }).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        Effect.provideService(PullRequestRoutingPermissions, trustedRouting),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );
      expect(result).toEqual({
        projectId: "project-1",
        projectTitle: "source project",
        workspaceRoot: "/srv/source/repo",
        title: "github title",
        state: "closed",
        ...(isDraft === undefined ? {} : { isDraft }),
        updatedAt: "2026-10-10T01:52:36Z",
      });
      expect(yield* Deferred.await(noted)).toEqual({
        reference: { projectId: "project-1", repository: "acme/web", number: 7 },
        state: "closed",
        ...(isDraft === undefined ? {} : { isDraft }),
      });
    }),
);

it.effect(
  "refreshes identity before writes and invalidates prior readers across router instances",
  () =>
    Effect.gen(function* () {
      let originAccountId = "123";
      const mutations: { environment: string; expectedAccountId: string }[] = [];
      const invalidations: { environment: string; input: unknown }[] = [];
      const identities: string[] = [];
      const clientFor = (local: boolean) => {
        const environment = local ? "local" : "origin";
        return {
          [local ? WS_METHODS.pullRequestsRoutingIdentity : WS_METHODS.pullRequestsRouting]: () =>
            Effect.sync(() => {
              identities.push(environment);
              return {
                host: "github.com",
                provider: "github",
                viewer: "maria-rcks",
                accountId: local ? "123" : originAccountId,
              };
            }),
          [WS_METHODS.pullRequestsSummary]: () => (local ? Effect.succeed(null) : Effect.never),
          [WS_METHODS.pullRequestsRunAction]: (input: { expectedAccountId: string }) =>
            Effect.sync(() => {
              mutations.push({ environment, expectedAccountId: input.expectedAccountId });
            }),
          [WS_METHODS.pullRequestsInvalidate]: (input: unknown) =>
            Effect.sync(() => {
              invalidations.push({ environment, input });
            }),
        } as unknown as WsRpcProtocolClient;
      };
      const { environmentRegistry, supervisor } = yield* makeTestRuntime(
        clientFor(false),
        clientFor(true),
      );
      const reference = {
        projectId: ProjectId.make("project-1"),
        repository: "acme/web",
        number: 7,
      };
      const hostedReference = { ...reference, host: "github.com", allowStale: false };
      const route = createPullRequestRouter();
      yield* Effect.gen(function* () {
        yield* route(WS_METHODS.pullRequestsSummary, reference);
        originAccountId = "456";
        yield* route(WS_METHODS.pullRequestsRunAction, { ...reference, action: "merge" });

        expect(identities.filter((environment) => environment === "origin")).toHaveLength(2);
        expect(mutations).toEqual([{ environment: "origin", expectedAccountId: "456" }]);
        expect(invalidations).toEqual(
          expect.arrayContaining([
            { environment: "origin", input: { reference: expect.objectContaining(reference) } },
            { environment: "origin", input: { reference: hostedReference } },
            { environment: "local", input: { reference: hostedReference } },
            { environment: "origin", input: {} },
            { environment: "local", input: {} },
          ]),
        );

        invalidations.length = 0;
        const refresh = createPullRequestRouter();
        yield* refresh(WS_METHODS.pullRequestsInvalidate, { reference });
        expect(invalidations).toContainEqual({
          environment: "local",
          input: { reference: hostedReference },
        });

        invalidations.length = 0;
        yield* refresh(WS_METHODS.pullRequestsInvalidate, {});
        expect(invalidations).toContainEqual({ environment: "local", input: {} });
      }).pipe(
        Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        Effect.provideService(PullRequestRoutingPermissions, trustedRouting),
        Effect.provideService(RpcPermissionGuard, { authorize: () => Effect.void }),
        Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
      );
    }),
);

it.effect.each(["closed", "draft", "permission", "stack", "method"] as const)(
  "rejects an unsafe quick merge with %s and keeps later actions running",
  (reason) =>
    Effect.gen(function* () {
      const calls: string[] = [];
      const client = {
        [WS_METHODS.pullRequestsDetail]: () =>
          Effect.succeed({
            state: reason === "closed" ? "closed" : "open",
            isDraft: reason === "draft",
            capabilities: { actions: ["merge"], stackActions: true },
            viewerPermissions: { actions: reason === "permission" ? [] : ["merge"] },
          }),
        [WS_METHODS.pullRequestsStack]: () => Effect.succeed(reason === "stack" ? {} : null),
        [WS_METHODS.pullRequestsRunAction]: (input: { action: string }) =>
          Effect.sync(() => calls.push(input.action)),
      } as unknown as WsRpcProtocolClient;
      const { atoms, registry } = yield* makeTestRuntime(client);
      const target = {
        environmentId: TARGET.environmentId,
        input: { projectId: ProjectId.make("project-1"), repository: "acme/web", number: 1 },
      };
      const merge = yield* Effect.forkChild(
        Effect.exit(
          atoms.runAction.run(registry, {
            ...target,
            input: {
              ...target.input,
              action: "merge",
              resolveMergeMethod: () => {
                if (reason === "method") throw new Error("No merge method is available.");
                return "squash";
              },
            },
          }),
        ),
        { startImmediately: true },
      );
      const close = yield* Effect.forkChild(
        Effect.exit(
          atoms.runAction.run(registry, {
            ...target,
            input: { ...target.input, action: "close" },
          }),
        ),
        { startImmediately: true },
      );
      const results = yield* Fiber.joinAll([merge, close]);
      expect(results.map((result) => result._tag)).toEqual(["Failure", "Success"]);
      expect(calls).toEqual(["close"]);
    }),
);

it.effect("pins a quick merge to the head it judged mergeable unless the caller showed one", () =>
  Effect.gen(function* () {
    const pinned: Array<string | undefined> = [];
    const client = {
      [WS_METHODS.pullRequestsDetail]: () =>
        Effect.succeed({
          state: "open",
          isDraft: false,
          headSha: "checked-head",
          capabilities: { actions: ["merge"] },
          viewerPermissions: { actions: ["merge"] },
        }),
      [WS_METHODS.pullRequestsRunAction]: (input: { expectedHeadSha?: string }) =>
        Effect.sync(() => void pinned.push(input.expectedHeadSha)),
    } as unknown as WsRpcProtocolClient;
    const { atoms, registry } = yield* makeTestRuntime(client);
    const input = {
      projectId: ProjectId.make("project-1"),
      repository: "acme/web",
      number: 1,
      action: "merge" as const,
      resolveMergeMethod: () => "squash" as const,
    };
    for (const shown of [{}, { expectedHeadSha: "shown-head" }]) {
      yield* atoms.runAction.run(registry, {
        environmentId: TARGET.environmentId,
        input: { ...input, ...shown },
      });
    }
    expect(pinned).toEqual(["checked-head", "shown-head"]);
  }),
);

const actionReference = {
  projectId: ProjectId.make("project-1"),
  host: "github.example.com",
  repository: "acme/web",
  number: 1,
};
const actionReply = {
  ...actionReference,
  provider: "github",
  title: "Ship it",
  url: "https://github.example.com/acme/web/pull/1",
  headBranch: "feature",
  baseBranch: "main",
  state: "merged" as const,
  isDraft: false,
  updatedAt: "2026-10-27T10:00:00Z",
  observedAt: 200,
};

const actionListEntry: PullRequestListEntry = {
  ...actionReply,
  provider: SourceControlProviderKind.make("github"),
  projectTitle: "Web",
  state: "open",
  author: null,
  mergeability: "unknown",
  additions: 0,
  deletions: 0,
  createdAt: actionReply.updatedAt,
  viewerReviewRequested: false,
  labels: [],
};

function actionReplyClient(overrides: Record<string, unknown> = {}) {
  return {
    [WS_METHODS.pullRequestsSubscribeRefreshes]: () => Stream.never,
    [WS_METHODS.pullRequestsRunAction]: () => Effect.succeed(actionReply),
    ...overrides,
  } as unknown as WsRpcProtocolClient;
}

it.effect("shows an action's reply in loaded readers and moves list rows without reads", () =>
  Effect.gen(function* () {
    const reads: string[] = [];
    const open = { ...actionReference, state: "open", isDraft: true, observedAt: 100 };
    const read = (name: string) => () =>
      Effect.sync(() => {
        reads.push(name);
        return open;
      });
    const replies: unknown[] = [];
    const listAnswers: unknown[] = [];
    const client = actionReplyClient({
      [WS_METHODS.pullRequestsDetail]: read("detail"),
      [WS_METHODS.pullRequestsPreview]: read("preview"),
      [WS_METHODS.pullRequestsSummary]: read("summary"),
      [WS_METHODS.pullRequestsList]: (input: { readonly state: string }) =>
        Effect.sync(() => {
          reads.push(`list:${input.state}`);
          return {
            entries: input.state === "merged" ? [] : [open],
            viewers: {},
            providers: [],
            errors: [],
            truncated: false,
            nextCursors: {},
          };
        }),
    });
    const saved = new Map<string, string>();
    const { atoms, registry, runtime } = yield* makeTestRuntime(
      client,
      undefined,
      false,
      {
        actionReply: (target, reply) => Effect.sync(() => replies.push({ target, reply })),
        list: (_target, value) => Effect.sync(() => listAnswers.push(value.entries)),
      },
      {
        load: (_environmentId, key) => Effect.sync(() => Option.fromUndefinedOr(saved.get(key))),
        save: (_environmentId, key, payload) => Effect.sync(() => void saved.set(key, payload)),
      },
    );
    const target = { environmentId: TARGET.environmentId, input: actionReference };
    const list = (input: PullRequestListInput) =>
      atoms.list({ environmentId: target.environmentId, input });
    const readers: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
      atoms.detail(target),
      atoms.preview(target),
      createLinkedPullRequestSummaryAtomFamily(runtime, atoms.refreshes)(target),
    ];
    const all = list({ state: "all" });
    const openDrafts = list({ state: "open", filters: { draft: "only" } });
    const merged = list({ state: "merged" });
    for (const atom of [...readers, all, openDrafts, merged]) {
      registry.mount(atom);
      yield* Effect.promise(() => executeAtomQuery(registry, atom));
    }
    reads.length = 0;

    const answer = yield* Effect.exit(
      atoms.runAction.run(registry, { ...target, input: { ...target.input, action: "merge" } }),
    );

    expect(answer).toMatchObject({ _tag: "Success", value: actionReply });
    for (const atom of readers) {
      expect(Option.getOrThrow(AsyncResult.value(registry.get(atom)))).toMatchObject({
        state: "merged",
        isDraft: false,
        title: "Ship it",
      });
    }
    expect(Option.getOrThrow(AsyncResult.value(registry.get(all))).entries).toMatchObject([
      // The row keeps its own read time: the reply does not carry its checks or labels.
      { state: "merged", isDraft: false, observedAt: 100 },
    ]);
    expect(Option.getOrThrow(AsyncResult.value(registry.get(openDrafts))).entries).toEqual([]);
    expect(replies).toEqual([{ target, reply: actionReply }]);
    // A cold start paints the saved copy, so the patch must replace the saved answer.
    const summaryKey = queryPersistenceKey(
      "environment-data:pull-requests:linked-summary",
      actionReference,
    );
    expect(JSON.parse(saved.get(summaryKey) ?? "null")).toMatchObject({ state: "merged" });
    // Snapshot writers see the patched rows the way they see an answer.
    expect(listAnswers).toContainEqual([expect.objectContaining({ state: "merged" })]);
    // Only a read can place a row the listing did not hold.
    yield* AtomRegistry.getResult(registry, merged, { suspendOnWaiting: true });
    expect(reads).toEqual(["list:merged"]);
  }),
);

it.effect("keeps an action's reply when a refresh started before the action answers late", () =>
  Effect.gen(function* () {
    let state: "open" | "merged" = "open";
    let reads = 0;
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const settled = yield* Deferred.make<void>();
    const client = actionReplyClient({
      [WS_METHODS.pullRequestsDetail]: () =>
        Effect.gen(function* () {
          reads++;
          const snapshot = { ...actionReference, state, isDraft: false, observedAt: 100 };
          if (reads === 2) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release).pipe(
              Effect.onExit(() => Deferred.succeed(settled, undefined)),
            );
          }
          return snapshot;
        }),
      [WS_METHODS.pullRequestsRunAction]: () =>
        Effect.sync(() => {
          state = "merged";
          return actionReply;
        }),
    });
    const { atoms, registry } = yield* makeTestRuntime(client);
    const target = { environmentId: TARGET.environmentId, input: actionReference };
    const detail = atoms.detail(target);
    registry.mount(detail);
    yield* AtomRegistry.getResult(registry, detail, { suspendOnWaiting: true });
    registry.refresh(detail);
    yield* Deferred.await(started);

    yield* Effect.exit(
      atoms.runAction.run(registry, {
        ...target,
        input: { ...actionReference, action: "merge" },
      }),
    );
    yield* Deferred.succeed(release, undefined);
    yield* Deferred.await(settled);

    expect(
      (yield* AtomRegistry.getResult(registry, detail, { suspendOnWaiting: true })).state,
    ).toBe("merged");
    expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).state).toBe("merged");
  }),
);

it.effect("shares one refresh stream between independently created pull request readers", () =>
  Effect.gen(function* () {
    const revision = yield* SubscriptionRef.make(0);
    let subscriptions = 0;
    let title = "Original title";
    const client = {
      [WS_METHODS.pullRequestsSubscribeRefreshes]: () =>
        Stream.unwrap(
          Effect.sync(() => {
            subscriptions++;
            return SubscriptionRef.changes(revision);
          }),
        ),
      [WS_METHODS.pullRequestsSummary]: () => Effect.sync(() => ({ title, state: "open" })),
      [WS_METHODS.pullRequestsDetail]: () => Effect.sync(() => ({ title, state: "open" })),
    } as unknown as WsRpcProtocolClient;
    const { runtime, atoms, registry } = yield* makeTestRuntime(client);
    const target = {
      environmentId: TARGET.environmentId,
      input: { projectId: ProjectId.make("project-1"), repository: "acme/web", number: 1 },
    };
    const summary = createLinkedPullRequestSummaryAtomFamily(runtime)(target);
    const detail = atoms.detail(target);
    for (const atom of [summary, detail]) {
      const unmount = registry.mount(atom);
      yield* Effect.addFinalizer(() => Effect.sync(unmount));
      expect((yield* AtomRegistry.getResult(registry, atom)).title).toBe(title);
    }
    yield* AtomRegistry.getResult(
      registry,
      atoms.refreshes({ environmentId: target.environmentId, input: {} }),
    );
    expect(subscriptions).toBe(1);

    const changed = [summary, detail].map((atom) => {
      const ready = Latch.makeUnsafe();
      const stop = registry.subscribe(atom, (result) => {
        if (AsyncResult.isSuccess(result) && result.value.title === "Updated title") {
          ready.openUnsafe();
        }
      });
      return { ready, stop };
    });
    yield* Effect.addFinalizer(() => Effect.sync(() => changed.forEach(({ stop }) => stop())));
    title = "Updated title";
    yield* SubscriptionRef.update(revision, (value) => value + 1);
    for (const { ready } of changed) yield* ready.await;
    expect(subscriptions).toBe(1);
  }),
);

it.effect("shares close, reopen, and merge with an untouched client's mounted PR readers", () =>
  Effect.gen(function* () {
    const revision = yield* SubscriptionRef.make(0);
    let state: "open" | "closed" | "merged" = "open";
    const client = {
      [WS_METHODS.pullRequestsSubscribeRefreshes]: () => SubscriptionRef.changes(revision),
      [WS_METHODS.pullRequestsSummary]: () => Effect.sync(() => ({ state })),
      [WS_METHODS.pullRequestsDetail]: () => Effect.sync(() => ({ state })),
      [WS_METHODS.pullRequestsList]: () => Effect.sync(() => ({ entries: [{ number: 1, state }] })),
      [WS_METHODS.pullRequestsRunAction]: (input: {
        readonly action: "close" | "reopen" | "merge";
      }) =>
        Effect.gen(function* () {
          state =
            input.action === "close" ? "closed" : input.action === "merge" ? "merged" : "open";
          yield* SubscriptionRef.update(revision, (value) => value + 1);
        }),
    } as unknown as WsRpcProtocolClient;
    const writer = yield* makeTestRuntime(client);
    const reader = yield* makeTestRuntime(client);
    const target = {
      environmentId: TARGET.environmentId,
      input: {
        projectId: ProjectId.make("project-1"),
        host: "github.example.com",
        repository: "acme/web",
        number: 1,
      },
    };
    const detail = reader.atoms.detail(target);
    const summary = createLinkedPullRequestSummaryAtomFamily(
      reader.runtime,
      reader.atoms.refreshes,
    )(target);
    const list = reader.atoms.list({
      environmentId: TARGET.environmentId,
      input: { state: "all" },
    });
    const unmountDetail = reader.registry.mount(detail);
    const unmountSummary = reader.registry.mount(summary);
    const unmountList = reader.registry.mount(list);
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unmountDetail();
        unmountSummary();
        unmountList();
      }),
    );
    expect((yield* AtomRegistry.getResult(reader.registry, detail)).state).toBe("open");
    expect((yield* AtomRegistry.getResult(reader.registry, summary)).state).toBe("open");
    expect((yield* AtomRegistry.getResult(reader.registry, list)).entries[0]?.state).toBe("open");

    for (const [action, expected] of [
      ["close", "closed"],
      ["reopen", "open"],
      ["merge", "merged"],
    ] as const) {
      const detailChanged = Latch.makeUnsafe();
      const summaryChanged = Latch.makeUnsafe();
      const listChanged = Latch.makeUnsafe();
      const stops = [
        reader.registry.subscribe(detail, (result) => {
          if (AsyncResult.isSuccess(result) && result.value.state === expected) {
            detailChanged.openUnsafe();
          }
        }),
        reader.registry.subscribe(summary, (result) => {
          if (AsyncResult.isSuccess(result) && result.value.state === expected) {
            summaryChanged.openUnsafe();
          }
        }),
        reader.registry.subscribe(list, (result) => {
          if (AsyncResult.isSuccess(result) && result.value.entries[0]?.state === expected) {
            listChanged.openUnsafe();
          }
        }),
      ];
      yield* Effect.addFinalizer(() => Effect.sync(() => stops.forEach((stop) => stop())));
      const result = yield* Effect.exit(
        writer.atoms.runAction.run(writer.registry, {
          ...target,
          input: { ...target.input, action },
        }),
      );
      expect(Exit.isSuccess(result)).toBe(true);
      yield* detailChanged.await;
      yield* summaryChanged.await;
      yield* listChanged.await;
      expect((yield* AtomRegistry.getResult(reader.registry, detail)).state).toBe(expected);
      expect((yield* AtomRegistry.getResult(reader.registry, summary)).state).toBe(expected);
      expect((yield* AtomRegistry.getResult(reader.registry, list)).entries[0]?.state).toBe(
        expected,
      );
      stops.forEach((stop) => stop());
    }
  }),
);

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({
    sessionStateAtom: grantedSessions,
    initialConfigValueAtom: initialConfigs,
  }),
}));
const initialConfigs = Atom.family((_id: EnvironmentId) => Atom.make<unknown>(null));
const grantedSessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState>>(
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable" as const,
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthSourceControlWriteScope],
    }),
  ),
);

it.effect("denies a routed write when only the origin has source-control permission", () =>
  Effect.gen(function* () {
    let writes = 0;
    const identity = { host: "github.com", provider: "github", viewer: "test", accountId: "123" };
    const client = {
      [WS_METHODS.pullRequestsRouting]: () => Effect.succeed(identity),
      [WS_METHODS.pullRequestsRoutingIdentity]: () => Effect.succeed(identity),
      [WS_METHODS.pullRequestsRunAction]: () =>
        Effect.sync(() => {
          writes++;
        }),
    } as unknown as WsRpcProtocolClient;
    const fixture = yield* makeTestRuntime(client, client);
    const local = EnvironmentId.make("local-environment");
    const stop = fixture.registry.mount(grantedSessions(local));
    yield* Effect.addFinalizer(() => Effect.sync(stop));
    fixture.registry.set(
      grantedSessions(local),
      AsyncResult.success({
        authenticated: true,
        scopes: [],
        auth: {
          policy: "remote-reachable" as const,
          bootstrapMethods: [],
          sessionMethods: [],
          sessionCookieName: "test",
        },
      }),
    );
    const error = yield* createPullRequestRouter()(WS_METHODS.pullRequestsRunAction, {
      projectId: ProjectId.make("project"),
      repository: "acme/repo",
      number: 1,
      action: "merge",
    }).pipe(
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, fixture.environmentRegistry),
      Effect.provideService(EnvironmentSupervisor.EnvironmentSupervisor, fixture.supervisor),
      Effect.provideService(PullRequestRoutingPermissions, trustedRouting),
      Effect.provideService(RpcPermissionGuard, {
        authorize: (id, method, input) =>
          createCommandPermissions(fixture.runtime, method).authorize(fixture.registry, id, input),
      }),
      Effect.flip,
    );
    expect(error._tag).toBe("EnvironmentAuthorizationError");
    expect(writes).toBe(0);
  }),
);

const listResult = (entries: ReadonlyArray<object>) => ({
  entries,
  viewers: {},
  providers: [],
  errors: [],
  truncated: false,
  nextCursors: {},
});

it.effect.each([
  ["close", { state: "closed" }, "open"],
  ["reopen", { state: "open" }, "closed"],
  ["ready", { isDraft: false }, "open"],
  ["draft", { isDraft: true }, "open"],
  ["enable-auto-merge", { autoMergeEnabled: true }, "open"],
  ["disable-auto-merge", { autoMergeEnabled: false }, "open"],
] as const)("shows %s in loaded readers before the host replies", ([action, shown, from]) =>
  Effect.scoped(
    Effect.gen(function* () {
      let reads = 0;
      const sent = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const before = {
        ...actionReference,
        provider: "github",
        title: "Ship it",
        url: actionReply.url,
        author: null,
        headBranch: "feature",
        baseBranch: "main",
        state: from,
        isDraft: action === "ready",
        autoMergeEnabled: action === "disable-auto-merge",
        createdAt: "2026-10-27T08:00:00Z",
        updatedAt: "2026-10-27T09:00:00Z",
        observedAt: 100,
      };
      const read = () =>
        Effect.sync(() => {
          reads++;
          return before;
        });
      const client = actionReplyClient({
        [WS_METHODS.pullRequestsDetail]: read,
        [WS_METHODS.pullRequestsPreview]: read,
        [WS_METHODS.pullRequestsSummary]: read,
        [WS_METHODS.pullRequestsList]: () =>
          Effect.sync(() => {
            reads++;
            return listResult([before]);
          }),
        [WS_METHODS.pullRequestsRunAction]: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(sent, undefined);
            yield* Deferred.await(release);
            return { ...before, ...shown, updatedAt: "2026-10-27T10:00:00Z", observedAt: 200 };
          }),
      });
      const { atoms, registry, runtime } = yield* makeTestRuntime(client);
      const target = { environmentId: TARGET.environmentId, input: actionReference };
      const readers: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
        atoms.detail(target),
        atoms.preview(target),
        createLinkedPullRequestSummaryAtomFamily(runtime, atoms.refreshes)(target),
      ];
      const list = atoms.list({ environmentId: target.environmentId, input: { state: from } });
      for (const atom of [...readers, list]) {
        registry.mount(atom);
        yield* Effect.promise(() => executeAtomQuery(registry, atom));
      }
      reads = 0;

      const acting = yield* Effect.exit(
        atoms.runAction.run(registry, { ...target, input: { ...actionReference, action } }),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(sent);

      for (const atom of readers.slice(0, action.includes("auto-merge") ? 1 : readers.length)) {
        expect(Option.getOrThrow(AsyncResult.value(registry.get(atom)))).toMatchObject(shown);
      }
      const rows = Option.getOrThrow(AsyncResult.value(registry.get(list))).entries;
      if ("state" in shown) expect(rows).toEqual([]);
      else if ("isDraft" in shown) expect(rows).toMatchObject([shown]);
      else expect(rows).toHaveLength(1);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(acting);
      expect(Option.getOrThrow(AsyncResult.value(registry.get(readers[0]!)))).toMatchObject({
        ...shown,
        updatedAt: "2026-10-27T10:00:00Z",
      });
      // Only a reopen re-reads, for the branch data and permissions its reply lacks.
      expect(reads).toBe(action === "reopen" ? 1 : 0);
    }),
  ),
);

it.effect("puts readers back when the host refuses an action, and saves nothing it guessed", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const sent = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const open = { ...actionReference, state: "open", isDraft: false, observedAt: 100 };
      const saved = new Map<string, string>();
      const client = actionReplyClient({
        [WS_METHODS.pullRequestsDetail]: () => Effect.succeed(open),
        [WS_METHODS.pullRequestsList]: () => Effect.succeed(listResult([open])),
        [WS_METHODS.pullRequestsRunAction]: () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(sent, undefined);
            yield* Deferred.await(release);
            return yield* new PullRequestOperationError({
              operation: "runAction",
              detail: "You cannot close this pull request.",
            });
          }),
      });
      const { atoms, registry } = yield* makeTestRuntime(
        client,
        undefined,
        false,
        {},
        {
          load: (_environmentId, key) => Effect.sync(() => Option.fromUndefinedOr(saved.get(key))),
          save: (_environmentId, key, payload) => Effect.sync(() => void saved.set(key, payload)),
        },
      );
      const target = { environmentId: TARGET.environmentId, input: actionReference };
      const detail = atoms.detail(target);
      const list = atoms.list({ environmentId: target.environmentId, input: { state: "open" } });
      const loaded: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
        detail,
        list,
      ];
      for (const atom of loaded) {
        registry.mount(atom);
        yield* Effect.promise(() => executeAtomQuery(registry, atom));
      }

      const acting = yield* Effect.exit(
        atoms.runAction.run(registry, {
          ...target,
          input: { ...actionReference, action: "close" },
        }),
      ).pipe(Effect.forkScoped);
      yield* Deferred.await(sent);
      expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).state).toBe("closed");
      const held = Option.getOrThrow(
        AsyncResult.value(registry.get(pullRequestHostAnswer(list))),
      ).entries;
      const shownHeld = () =>
        editHeldPullRequestListEntries({ state: "open" }, held, () =>
          registry.get(pullRequestPendingEditsFor(target.environmentId, actionReference)),
        );
      expect(shownHeld()).toEqual([]);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(acting))._tag).toBe("Failure");

      expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).state).toBe("open");
      expect(Option.getOrThrow(AsyncResult.value(registry.get(list))).entries).toMatchObject([
        { state: "open" },
      ]);
      expect(shownHeld()).toMatchObject([{ state: "open" }]);
      expect([...saved.values()].some((payload) => payload.includes('"closed"'))).toBe(false);
    }),
  ),
);

it.effect.each(["accepted", "refused"] as const)(
  "shows a title edit at once and keeps it only when the host takes it (%s)",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        let title = "Original";
        let reads = 0;
        const sent = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const read = () =>
          Effect.sync(() => {
            reads++;
            return { ...actionReference, state: "open", title, observedAt: reads };
          });
        const client = actionReplyClient({
          [WS_METHODS.pullRequestsDetail]: read,
          [WS_METHODS.pullRequestsPreview]: read,
          [WS_METHODS.pullRequestsList]: () =>
            Effect.sync(() => {
              reads++;
              return listResult([
                { ...actionReference, state: "open", title, updatedAt: actionReply.updatedAt },
              ]);
            }),
          [WS_METHODS.pullRequestsUpdate]: (input: { readonly title: string }) =>
            Effect.gen(function* () {
              yield* Deferred.succeed(sent, undefined);
              yield* Deferred.await(release);
              if (outcome === "refused") return yield* new MutationRefused();
              title = input.title;
            }),
        });
        let held: ReadonlyArray<PullRequestListEntry> = [];
        let observedTitle = "Original";
        const handlers = {
          detail: (_target: unknown, detail: { readonly title: string }) =>
            Effect.sync(() => {
              observedTitle = detail.title;
            }),
          acceptedEdit: (
            _target: unknown,
            edit: Parameters<typeof applyPullRequestSummaryEdits>[2][number],
          ) =>
            Effect.sync(() => {
              observedTitle = edit.title ?? observedTitle;
              held = editHeldPullRequestListEntries({ state: "open" }, held, () => [edit]);
            }),
        };
        const { atoms, registry } = yield* makeTestRuntime(client, undefined, false, handlers);
        const target = { environmentId: TARGET.environmentId, input: actionReference };
        const detail = atoms.detail(target);
        const preview = atoms.preview(target);
        const list = atoms.list({ environmentId: target.environmentId, input: { state: "open" } });
        const loaded: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
          detail,
          preview,
          list,
        ];
        for (const atom of loaded) {
          registry.mount(atom);
          yield* Effect.promise(() => executeAtomQuery(registry, atom));
        }
        held = Option.getOrThrow(
          AsyncResult.value(registry.get(pullRequestHostAnswer(list))),
        ).entries;
        const retained = heldPullRequestListEntriesAtom(
          target.environmentId,
          { state: "open" },
          held,
        );
        registry.mount(retained);
        const titles = () => [
          Option.getOrThrow(AsyncResult.value(registry.get(detail))).title,
          Option.getOrThrow(AsyncResult.value(registry.get(preview))).title,
          Option.getOrThrow(AsyncResult.value(registry.get(list))).entries[0]?.title,
          applyPullRequestSummaryEdits(
            actionReference,
            {
              ...actionReply,
              provider: SourceControlProviderKind.make("github"),
              title: observedTitle,
            },
            registry.get(pullRequestPendingEditsAtom(target.environmentId)),
          )?.title,
        ];

        const editing = yield* Effect.exit(
          atoms.update.run(registry, { ...target, input: { ...actionReference, title: "Edited" } }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(sent);
        expect(titles()).toEqual(["Edited", "Edited", "Edited", "Edited"]);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(editing);

        expect(titles()).toEqual(
          outcome === "refused"
            ? ["Original", "Original", "Original", "Original"]
            : ["Edited", "Edited", "Edited", "Edited"],
        );
        expect(observedTitle).toBe(outcome === "refused" ? "Original" : "Edited");
        expect(held[0]?.title).toBe(outcome === "refused" ? "Original" : "Edited");
        expect(Option.getOrThrow(AsyncResult.value(registry.get(retained)))[0]?.title).toBe(
          outcome === "refused" ? "Original" : "Edited",
        );
        // The edit is known, so no reader asks the host again.
        expect(reads).toBe(3);
      }),
    ),
);

it.effect.each(["accepted", "refused"] as const)(
  "keeps a label change on retained rows only when the host takes it (%s)",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const existing = { name: "existing", color: "111111" };
        const added = { name: "new", color: "abcdef" };
        const client = actionReplyClient({
          [WS_METHODS.pullRequestsDetail]: () =>
            Effect.succeed({ ...actionReference, state: "open", labels: [existing] }),
          [WS_METHODS.pullRequestsLabelCandidates]: () =>
            Effect.succeed({
              candidates: [
                { ...existing, description: null, isApplied: true },
                { ...added, description: null, isApplied: false },
              ],
              truncated: false,
            }),
          [WS_METHODS.pullRequestsSetLabels]: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(sent, undefined);
              yield* Deferred.await(release);
              if (outcome === "refused") return yield* new MutationRefused();
            }),
        });
        let held: ReadonlyArray<PullRequestListEntry> = [
          { ...actionListEntry, labels: [existing] },
        ];
        const { atoms, registry } = yield* makeTestRuntime(client, undefined, false, {
          acceptedEdit: (_target, edit) =>
            Effect.sync(() => {
              held = editHeldPullRequestListEntries({ state: "open" }, held, () => [edit]);
            }),
        });
        const target = { environmentId: TARGET.environmentId, input: actionReference };
        const retained = heldPullRequestListEntriesAtom(
          target.environmentId,
          { state: "open" },
          held,
        );
        registry.mount(retained);
        const detail = atoms.detail(target);
        const candidates = atoms.labelCandidates(target);
        const loaded: ReadonlyArray<Atom.Atom<AsyncResult.AsyncResult<object, unknown>>> = [
          detail,
          candidates,
        ];
        for (const atom of loaded) {
          registry.mount(atom);
          yield* Effect.promise(() => executeAtomQuery(registry, atom));
        }

        const labelling = yield* Effect.exit(
          atoms.setLabels.run(registry, {
            ...target,
            input: { ...actionReference, labels: ["new"], applied: true },
          }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(sent);
        expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).labels).toEqual([
          existing,
          added,
        ]);
        expect(
          Option.getOrThrow(AsyncResult.value(registry.get(candidates))).candidates.map(
            (candidate) => candidate.isApplied,
          ),
        ).toEqual([true, true]);
        yield* Deferred.succeed(release, undefined);
        expect((yield* Fiber.join(labelling))._tag).toBe(
          outcome === "refused" ? "Failure" : "Success",
        );
        expect(held[0]?.labels).toEqual(outcome === "refused" ? [existing] : [existing, added]);
        expect(Option.getOrThrow(AsyncResult.value(registry.get(retained)))[0]?.labels).toEqual(
          outcome === "refused" ? [existing] : [existing, added],
        );

        expect(Option.getOrThrow(AsyncResult.value(registry.get(detail))).labels).toEqual(
          outcome === "refused" ? [existing] : [existing, added],
        );
        expect(
          Option.getOrThrow(AsyncResult.value(registry.get(candidates))).candidates.map(
            (candidate) => candidate.isApplied,
          ),
        ).toEqual(outcome === "refused" ? [true, false] : [true, true]);
      }),
    ),
);

it.effect.each(["accepted"] as const)(
  "shows a close in the checks read the panel takes its state from (%s)",
  (outcome) =>
    Effect.scoped(
      Effect.gen(function* () {
        const sent = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let reads = 0;
        const client = actionReplyClient({
          [WS_METHODS.pullRequestsChecks]: () =>
            reads++ === 0
              ? Effect.succeed({ state: "open", checks: [], observedAt: 100 })
              : Effect.never,
          [WS_METHODS.pullRequestsRunAction]: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(sent, undefined);
              yield* Deferred.await(release);
              if (outcome === "accepted") return { ...actionReply, state: "closed" as const };
              return yield* new PullRequestOperationError({
                operation: "runAction",
                detail: "You cannot close this pull request.",
              });
            }),
        });
        const { atoms, registry } = yield* makeTestRuntime(client);
        const target = { environmentId: TARGET.environmentId, input: actionReference };
        const checks = atoms.checks(target);
        registry.mount(checks);
        yield* Effect.promise(() => executeAtomQuery(registry, checks));
        const state = () => Option.getOrThrow(AsyncResult.value(registry.get(checks)))?.state;

        const acting = yield* Effect.exit(
          atoms.runAction.run(registry, {
            ...target,
            input: { ...actionReference, action: "close" },
          }),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(sent);
        expect(state()).toBe("closed");
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(acting);
        // An accepted close stays while the next checks read is still out.
        expect(state()).toBe(outcome === "accepted" ? "closed" : "open");
      }),
    ),
);

it.effect("paints a saved stack answer at once while the host read is out", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const saved = new Map<string, string>();
      const store = {
        load: (_environmentId: EnvironmentId, key: string) =>
          Effect.sync(() => Option.fromUndefinedOr(saved.get(key))),
        save: (_environmentId: EnvironmentId, key: string, payload: string) =>
          Effect.sync(() => void saved.set(key, payload)),
      };
      const earlier = yield* makeTestRuntime(
        {
          [WS_METHODS.pullRequestsStack]: () => Effect.succeed(null),
        } as unknown as WsRpcProtocolClient,
        undefined,
        false,
        {},
        store,
      );
      const target = { environmentId: TARGET.environmentId, input: actionReference };
      const stacks = createPullRequestStackAtomFamily(earlier.runtime);
      const first = stacks(target);
      earlier.registry.mount(first);
      yield* Effect.promise(() => executeAtomQuery(earlier.registry, first));
      expect(earlier.registry.get(stacks.answered(target))).toBe(true);

      // A later session finds the answer saved while its own read waits on the host.
      const sent = yield* Deferred.make<void>();
      const waiting = yield* makeTestRuntime(
        {
          [WS_METHODS.pullRequestsStack]: () =>
            Deferred.succeed(sent, undefined).pipe(Effect.andThen(Effect.never)),
        } as unknown as WsRpcProtocolClient,
        undefined,
        false,
        {},
        store,
      );
      const waitingStacks = createPullRequestStackAtomFamily(waiting.runtime);
      const stack = waitingStacks(target);
      waiting.registry.mount(stack);
      yield* Deferred.await(sent);
      expect(waiting.registry.get(stack)).toMatchObject({ _tag: "Success", value: null });
      // Offline, a saved answer settles without the host; only a host answer may clear a merge.
      expect(waiting.registry.get(waitingStacks.answered(target))).toBe(false);
    }),
  ),
);
