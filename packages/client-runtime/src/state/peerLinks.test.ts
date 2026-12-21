import {
  AuthAccessWriteScope,
  AuthStandardClientScopes,
  EnvironmentId,
  PeerLinkThreadReadError,
  SshBridgeId,
  WS_METHODS,
  type AuthSessionState,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadStreamItem,
  type PeerLinkSubscribeThreadInput,
  type PeerLinkSummary,
  type SshEnvironmentSummary,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { TestClock } from "effect/testing";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { LinkedThreadView } from "../linkedThread.ts";
import type { RpcSession } from "../rpc/session.ts";
import { v2MessageRow, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { createPeerLinkEnvironmentAtoms, linkThroughRoutes, peerLinkHealth } from "./peerLinks.ts";
import { createSshEnvironmentsAtoms } from "./sshEnvironments.ts";

// regression: #40544 earlier messages vanished when a linked thread's view opened again
it.effect(
  "keeps loaded messages when a linked thread retries and reopens on the same snapshot",
  () =>
    Effect.gen(function* () {
      const recent = v2MessageRow("Recent message", 2);
      const older = v2MessageRow("Earlier message", 1);
      const snapshot = (historyCursor: string): OrchestrationV2ThreadStreamItem => ({
        kind: "snapshot",
        snapshotSequence: 7,
        snapshotHash: "a".repeat(64),
        projection: { ...v2Projection, turnItems: [recent.item], visibleTurnItems: [recent] },
        historyCursor,
        hasMoreHistory: true,
      });
      const subscriptions = yield* Queue.unbounded<{
        ifSnapshotMatches: string | null | undefined;
        items: Queue.Queue<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError>;
        stopped: Deferred.Deferred<void>;
      }>();
      const requested: string[] = [];
      const client = {
        [WS_METHODS.peerLinksSubscribeThread]: ({
          ifSnapshotMatches,
        }: PeerLinkSubscribeThreadInput) =>
          Stream.unwrap(
            Effect.gen(function* () {
              const items = yield* Queue.unbounded<
                OrchestrationV2ThreadStreamItem,
                PeerLinkThreadReadError
              >();
              const stopped = yield* Deferred.make<void>();
              yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
              yield* Queue.offer(subscriptions, { ifSnapshotMatches, items, stopped });
              return Stream.fromQueue(items);
            }),
          ),
        [WS_METHODS.peerLinksThreadHistoryPage]: ({ cursor }: { cursor: string }) =>
          Effect.sync((): OrchestrationV2ThreadHistoryPage => {
            requested.push(cursor);
            return cursor === "before-recent"
              ? {
                  snapshotSequence: 7,
                  items: [older],
                  nextCursor: "before-earlier",
                  hasMoreHistory: true,
                }
              : { snapshotSequence: 7, items: [], nextCursor: null, hasMoreHistory: false };
          }),
      } as unknown as RpcSession["client"];
      const target = {
        environmentId: EnvironmentId.make("via"),
        input: { environmentId: EnvironmentId.make("linked"), threadId: v2ThreadId },
      };
      const supervisor = EnvironmentSupervisor.of({
        target: { environmentId: target.environmentId, label: "Via" },
        session: yield* SubscriptionRef.make(Option.some({ client })),
      } as unknown as EnvironmentSupervisor["Service"]);
      const environment = EnvironmentRegistry.of({
        followStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      } as Pick<EnvironmentRegistry["Service"], "followStream"> as EnvironmentRegistry["Service"]);
      const links = createPeerLinkEnvironmentAtoms(
        Atom.runtime(Layer.succeed(EnvironmentRegistry, environment)),
      );
      const registry = yield* Effect.acquireRelease(
        Effect.sync(() => AtomRegistry.make()),
        (registry) => Effect.sync(() => registry.dispose()),
      );
      const views = yield* Queue.unbounded<LinkedThreadView>();
      const open = () =>
        registry.subscribe(links.threadView(target), (result) => {
          if (AsyncResult.isSuccess(result)) Queue.offerUnsafe(views, result.value);
        });
      const visibleMessages = (view: LinkedThreadView) =>
        view.thread.projection?.visibleTurnItems.map((row) => row.sourceItemId);

      const unmount = open();
      const first = yield* Queue.take(subscriptions);
      expect(first.ifSnapshotMatches).toBeNull();
      yield* Queue.offer(first.items, snapshot("before-recent"));
      (yield* Queue.take(views)).loadEarlier();
      yield* Queue.take(views); // Loading.
      expect(visibleMessages(yield* Queue.take(views))).toEqual([
        older.sourceItemId,
        recent.sourceItemId,
      ]);
      const unreachable = new PeerLinkThreadReadError({
        reason: "unreachable",
        label: "Linked",
        message: "The linked machine is temporarily unreachable.",
      });
      yield* Queue.fail(first.items, unreachable);
      expect((yield* Queue.take(views)).error).toBe(unreachable);

      registry.refresh(links.threadView(target));
      yield* TestClock.adjust(0);
      const retry = yield* Queue.poll(subscriptions);
      if (Option.isNone(retry)) throw new Error("Refresh did not start a new linked thread read");
      yield* Queue.offer(retry.value.items, snapshot("before-recent"));
      const recovered = yield* Queue.take(views).pipe(
        Effect.repeat({ until: (view) => view.error === null }),
      );
      expect(visibleMessages(recovered)).toEqual([older.sourceItemId, recent.sourceItemId]);

      unmount();
      yield* Deferred.await(retry.value.stopped);

      open();
      const reopened = yield* Queue.take(subscriptions);
      expect(reopened.ifSnapshotMatches).toBe("a".repeat(64));
      yield* Queue.offer(reopened.items, { kind: "synchronized" });
      const resumed = yield* Queue.take(views);
      expect(resumed.thread).toEqual(recovered.thread);
      expect(visibleMessages(resumed)).toEqual([older.sourceItemId, recent.sourceItemId]);
      // Paging goes on from where the closed view stopped, without reading the same page again.
      expect(resumed.thread.historyCursor).toBe("before-earlier");
      expect(requested).toEqual(["before-recent"]);

      // A snapshot of another window replaces the rows held for the old one.
      yield* Queue.offer(reopened.items, snapshot("new-window"));
      const refreshed = yield* Queue.take(views);
      expect(visibleMessages(refreshed)).toEqual([recent.sourceItemId]);
      expect(refreshed.thread.historyCursor).toBe("new-window");
    }).pipe(Effect.scoped),
);

const now = DateTime.makeUnsafe("2026-11-20T00:00:00.000Z");
const id = (value: string) => EnvironmentId.make(value);

const link = (target: string, overrides: Partial<PeerLinkSummary> = {}): PeerLinkSummary => ({
  environmentId: id(target),
  label: target,
  urls: [`https://${target}.example`],
  access: "full-access",
  status: "reachable",
  linkedAt: now,
  lastReachedAt: now,
  lastError: null,
  expiresAt: DateTime.makeUnsafe("2026-12-20T00:00:00.000Z"),
  ...overrides,
});

describe("peerLinkHealth", () => {
  it("asks for Noise configuration when an unreachable link has no address left", () => {
    expect(
      peerLinkHealth(link("quiet", { status: "unreachable", urls: [], lastError: null }), now),
    ).toEqual({
      kind: "unreachable",
      detail: "Configure this peer's Noise pin or trusted direct HTTPS origin on this host.",
    });
  });

  it("prefers the Noise hint over a stale last error when no address is left", () => {
    expect(
      peerLinkHealth(
        link("quiet", { status: "unreachable", urls: [], lastError: "Timed out" }),
        now,
      ),
    ).toEqual({
      kind: "unreachable",
      detail: "Configure this peer's Noise pin or trusted direct HTTPS origin on this host.",
    });
  });

  it("keeps the detail empty when an unreachable link still has addresses", () => {
    expect(peerLinkHealth(link("quiet", { status: "unreachable", lastError: null }), now)).toEqual({
      kind: "unreachable",
      detail: null,
    });
  });
});

describe("linkThroughRoutes", () => {
  it("offers only machines another environment reaches over a full-access link that answers", () => {
    const routes = linkThroughRoutes({
      sourceEnvironmentId: id("source"),
      hosts: [
        { environmentId: id("source"), links: [link("own")] },
        {
          environmentId: id("via"),
          links: [
            link("open"),
            link("source"),
            link("supervised", { access: "approval-required" }),
            link("down", { status: "unreachable" }),
            link("lapsed", { expiresAt: now }),
          ],
        },
        { environmentId: id("later"), links: [link("open")] },
      ],
      now,
    });
    expect([...routes.values()]).toEqual([
      {
        viaEnvironmentId: id("via"),
        environmentId: id("open"),
        label: "open",
        urls: ["https://open.example"],
      },
    ]);
  });
});

it.effect("refreshes other hosts' peer link lists when an SSH bridge changes reachability", () =>
  Effect.gen(function* () {
    const hostA = EnvironmentId.make("host-a");
    const hostC = EnvironmentId.make("host-c");
    const bridgeId = SshBridgeId.make("bridge_1234");
    let bridgeEnabled = false;
    const summary = (): SshEnvironmentSummary => ({
      id: bridgeId,
      target: { alias: "cloud-ide", hostname: "cloud.ide", username: null, port: null },
      environmentId: id("cloud-ide"),
      label: "Cloud IDE",
      machine: "linux",
      bridgeEnabled,
      hasSavedPassword: false,
      status: "connected",
      lastReachedAt: now,
      lastError: null,
      createdAt: now,
      updatedAt: now,
    });
    const listStatuses = yield* Queue.unbounded<PeerLinkSummary["status"]>();
    const clientA = {
      [WS_METHODS.sshEnvironmentsSetBridgeEnabled]: (input: { readonly bridgeEnabled: boolean }) =>
        Effect.sync(() => {
          bridgeEnabled = input.bridgeEnabled;
          return summary();
        }),
      [WS_METHODS.sshEnvironmentsList]: () => Effect.succeed({ environments: [summary()] }),
      [WS_METHODS.sshEnvironmentsListShared]: () => Effect.succeed({ environments: [] }),
    } as unknown as RpcSession["client"];
    const clientC = {
      [WS_METHODS.peerLinksList]: () =>
        Effect.succeed({
          links: [
            link("cloud-ide", {
              bridged: true,
              status: bridgeEnabled ? "reachable" : "unreachable",
            }),
          ],
        }),
    } as unknown as RpcSession["client"];
    const connectedState: SupervisorConnectionState = {
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
    };
    const sessionState: AuthSessionState = {
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "t3_session",
      },
      scopes: [...AuthStandardClientScopes, AuthAccessWriteScope],
    };
    const makeSupervisor = (environmentId: EnvironmentId, client: RpcSession["client"]) =>
      Effect.gen(function* () {
        const target = new PrimaryConnectionTarget({
          environmentId,
          label: environmentId,
          httpBaseUrl: `https://${environmentId}.example`,
          wsBaseUrl: `wss://${environmentId}.example`,
        });
        return EnvironmentSupervisor.of({
          target,
          state: yield* SubscriptionRef.make(connectedState),
          session: yield* SubscriptionRef.make(
            Option.some({
              client,
              closed: Effect.never,
              transport: "noise" as const,
              authSessionState: sessionState,
            }),
          ),
          prepared: yield* SubscriptionRef.make(
            Option.some({
              environmentId,
              label: environmentId,
              httpBaseUrl: target.httpBaseUrl,
              socketUrl: `${target.wsBaseUrl}/ws`,
              httpAuthorization: { _tag: "Bearer", token: "test-token" },
              target,
              transport: "noise" as const,
            }),
          ),
        } as unknown as EnvironmentSupervisor["Service"]);
      });
    const supervisors = new Map([
      [hostA, yield* makeSupervisor(hostA, clientA)],
      [hostC, yield* makeSupervisor(hostC, clientC)],
    ]);
    const environment = EnvironmentRegistry.of({
      run: (environmentId, effect) =>
        Effect.provideService(effect, EnvironmentSupervisor, supervisors.get(environmentId)!),
      followStream: (environmentId, stream) =>
        Stream.provideService(stream, EnvironmentSupervisor, supervisors.get(environmentId)!),
      stateChanges: (environmentId) =>
        SubscriptionRef.changes(supervisors.get(environmentId)!.state),
    } as Pick<
      EnvironmentRegistry["Service"],
      "run" | "followStream" | "stateChanges"
    > as EnvironmentRegistry["Service"]);
    const atomRuntime = Atom.runtime(Layer.succeed(EnvironmentRegistry, environment));
    const sshEnvironments = createSshEnvironmentsAtoms(atomRuntime);
    const peerLinks = createPeerLinkEnvironmentAtoms(atomRuntime, {
      bridgeReachabilityVersion: sshEnvironments.bridgeReachabilityVersion,
    });
    const registry = yield* Effect.acquireRelease(
      Effect.sync(() => AtomRegistry.make()),
      (registry) => Effect.sync(() => registry.dispose()),
    );
    const unmount = registry.subscribe(
      peerLinks.list({ environmentId: hostC, input: {} }),
      (result) => {
        if (AsyncResult.isSuccess(result) && !result.waiting) {
          const status = result.value.links[0]?.status;
          if (status !== undefined) Queue.offerUnsafe(listStatuses, status);
        }
      },
      { immediate: true },
    );
    yield* Effect.addFinalizer(() => Effect.sync(unmount));

    expect(yield* Queue.take(listStatuses)).toBe("unreachable");

    const enabled = yield* sshEnvironments.setBridgeEnabled.run(registry, {
      environmentId: hostA,
      input: { id: bridgeId, bridgeEnabled: true },
    });
    expect(enabled.bridgeEnabled).toBe(true);
    expect(yield* Queue.take(listStatuses)).toBe("reachable");

    const disabled = yield* sshEnvironments.setBridgeEnabled.run(registry, {
      environmentId: hostA,
      input: { id: bridgeId, bridgeEnabled: false },
    });
    expect(disabled.bridgeEnabled).toBe(false);
    expect(yield* Queue.take(listStatuses)).toBe("unreachable");
  }).pipe(Effect.scoped),
);
