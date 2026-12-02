import {
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  EnvironmentId,
  PeerLinkThreadReadError,
  WS_METHODS,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadStreamItem,
  type PeerLinkSummary,
  type PeerLinkWakeResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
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
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import { LINKED_THREAD_RETRY_MS, type LinkedThreadView } from "../linkedThread.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { v2MessageRow, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import { createPeerLinkEnvironmentAtoms, linkThroughRoutes } from "./peerLinks.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.initial()),
);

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
        projection: { ...v2Projection, turnItems: [recent.item], visibleTurnItems: [recent] },
        historyCursor,
        hasMoreHistory: true,
      });
      const subscriptions = yield* Queue.unbounded<{
        items: Queue.Queue<OrchestrationV2ThreadStreamItem, PeerLinkThreadReadError>;
        stopped: Deferred.Deferred<void>;
      }>();
      const requested: string[] = [];
      const client = {
        [WS_METHODS.peerLinksSubscribeThread]: () =>
          Stream.unwrap(
            Effect.gen(function* () {
              const items = yield* Queue.unbounded<
                OrchestrationV2ThreadStreamItem,
                PeerLinkThreadReadError
              >();
              const stopped = yield* Deferred.make<void>();
              yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
              yield* Queue.offer(subscriptions, { items, stopped });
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
      yield* Queue.offer(reopened.items, snapshot("before-recent"));
      const resumed = yield* Queue.take(views);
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

describe("wake", () => {
  it.effect("is asked for by a person only: a view that reads again never wakes the machine", () =>
    Effect.gen(function* () {
      const target = new PrimaryConnectionTarget({
        environmentId: id("via"),
        label: "Via",
        httpBaseUrl: "https://via.example.test",
        wsBaseUrl: "wss://via.example.test",
      });
      let reads = 0;
      const wakes: Array<unknown> = [];
      let outcome: PeerLinkWakeResult = { type: "woken" };
      const client = {
        [WS_METHODS.peerLinksSubscribeThread]: (input: unknown) =>
          Stream.suspend(() => {
            reads += 1;
            // The read carries nothing a server could take for a request to wake.
            expect(input).toEqual({ environmentId: id("linked"), threadId: v2ThreadId });
            return Stream.fail(
              new PeerLinkThreadReadError({
                reason: "unreachable",
                label: "Linked",
                message: "Linked did not answer.",
              }),
            );
          }),
        [WS_METHODS.peerLinksWake]: (input: unknown) =>
          Effect.sync(() => {
            wakes.push(input);
            return outcome;
          }),
      } as unknown as WsRpcProtocolClient;
      const session = { client } as unknown as RpcSession;
      const supervisor = EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      } as unknown as EnvironmentSupervisor["Service"]);
      const environment = EnvironmentRegistry.of({
        run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        followStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry["Service"]);
      const links = createPeerLinkEnvironmentAtoms(
        Atom.runtime(Layer.succeed(EnvironmentRegistry, environment)),
      );
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const view = {
        environmentId: target.environmentId,
        input: { environmentId: id("linked"), threadId: v2ThreadId },
      };
      registry.mount(sessions(target.environmentId));
      registry.set(
        sessions(target.environmentId),
        AsyncResult.success({
          authenticated: true,
          auth: {
            policy: "remote-reachable",
            bootstrapMethods: [],
            sessionMethods: [],
            sessionCookieName: "test",
          },
          scopes: [AuthOrchestrationOperateScope],
          permissions: [AuthOrchestrationOperateScope],
        }),
      );

      // A mounted view, its own retry after a wait, and a refresh such as a reconnect's.
      registry.mount(links.threadView(view));
      yield* TestClock.adjust(0);
      yield* TestClock.adjust(LINKED_THREAD_RETRY_MS);
      registry.refresh(links.threadView(view));
      yield* TestClock.adjust(0);
      const passive = reads;
      expect(passive).toBeGreaterThan(1);
      expect(wakes).toEqual([]);

      // The person's open: one request, and the view reads again once the machine is up.
      yield* links.wake.run(registry, view);
      yield* TestClock.adjust(0);
      expect(wakes).toEqual([view.input]);
      expect(registry.get(links.wakeState(view))).toEqual({ phase: "idle" });
      expect(reads).toBe(passive + 1);

      outcome = { type: "failed", message: "The wake command for Linked failed (exit 1)." };
      yield* links.wake.run(registry, view);
      expect(registry.get(links.wakeState(view))).toEqual({
        phase: "failed",
        message: "The wake command for Linked failed (exit 1).",
      });
      expect(reads).toBe(passive + 1);

      outcome = { type: "no_wake_command" };
      yield* links.wake.run(registry, view);
      expect(registry.get(links.wakeState(view))).toEqual({ phase: "offline" });
    }).pipe(Effect.scoped),
  );
});

describe("refreshNamesLacking", () => {
  // regression: #41707 a link made outside this client stayed unknown while the names were read
  it.effect("rereads fresh names that lack a wanted machine, once per miss", () =>
    Effect.gen(function* () {
      const target = new PrimaryConnectionTarget({
        environmentId: id("via"),
        label: "Via",
        httpBaseUrl: "https://via.example.test",
        wsBaseUrl: "wss://via.example.test",
      });
      let stored = [{ environmentId: id("known"), label: "Known" }];
      let reads = 0;
      const client = {
        [WS_METHODS.peerLinksNames]: () =>
          Effect.sync(() => {
            reads += 1;
            return { links: stored };
          }),
      } as unknown as WsRpcProtocolClient;
      const session = { client } as unknown as RpcSession;
      const supervisor = EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          phase: "connected",
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      } as unknown as EnvironmentSupervisor["Service"]);
      const environment = EnvironmentRegistry.of({
        run: (_id, effect) => Effect.provideService(effect, EnvironmentSupervisor, supervisor),
        followStream: (_id, stream) =>
          Stream.provideService(stream, EnvironmentSupervisor, supervisor),
      } as EnvironmentRegistry["Service"]);
      const links = createPeerLinkEnvironmentAtoms(
        Atom.runtime(Layer.succeed(EnvironmentRegistry, environment)),
      );
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const names = links.names({ environmentId: target.environmentId, input: {} });
      registry.mount(names);
      const settled = () =>
        AtomRegistry.toStream(registry, names).pipe(
          Stream.filter((result) => AsyncResult.isSuccess(result) && !result.waiting),
          Stream.runHead,
          Effect.map(Option.getOrThrow),
        );
      yield* settled();
      expect(reads).toBe(1);

      links.refreshNamesLacking(registry, target.environmentId, [id("known")]);
      expect(reads).toBe(1);

      // Linked from the CLI or another client inside the names' stale time: the server has it,
      // this client was not told.
      stored = [...stored, { environmentId: id("new"), label: "New" }];
      links.refreshNamesLacking(registry, target.environmentId, [id("new")]);
      // A second reader meeting the same machine joins the read under way.
      links.refreshNamesLacking(registry, target.environmentId, [id("new")]);
      const reread = yield* settled();
      expect(reads).toBe(2);
      expect(
        AsyncResult.isSuccess(reread) && reread.value.links.map((link) => link.environmentId),
      ).toEqual([id("known"), id("new")]);
    }).pipe(Effect.scoped),
  );
});
