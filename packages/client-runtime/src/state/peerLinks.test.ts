import {
  EnvironmentId,
  PeerLinkThreadReadError,
  ProjectId,
  WS_METHODS,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadStreamItem,
  type PeerLinkSummary,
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
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { LinkedThreadView } from "../linkedThread.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { v2MessageRow, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  createPeerLinkEnvironmentAtoms,
  linkThroughRoutes,
  resolveHandoffProjectSelection,
  type HandoffProjectLike,
} from "./peerLinks.ts";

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

describe("resolveHandoffProjectSelection", () => {
  const target = id("box");
  const project = (
    name: string,
    overrides: Partial<HandoffProjectLike> = {},
  ): HandoffProjectLike => ({
    id: ProjectId.make(`project:${name}`),
    environmentId: target,
    title: name,
    workspaceRoot: `/workspace/${name}`,
    archivedAt: null,
    pinnedAt: null,
    isScratch: false,
    repositoryIdentity: null,
    ...overrides,
  });

  it("orders server choices, pinned, regular, and scratch, filters archived, and disambiguates paths", () => {
    const syncedChoice = project("t3code", {
      id: ProjectId.make("choice-synced"),
      workspaceRoot: "/workspace/repos/t3code",
    });
    const archivedChoice = project("t3code-old", {
      id: ProjectId.make("choice-archived"),
      workspaceRoot: "/workspace/old/t3code",
      archivedAt: "2026-11-01T00:00:00.000Z",
    });
    const archivedOther = project("archived", {
      archivedAt: "2026-11-01T00:00:00.000Z",
    });
    const scratch = project("No project", {
      id: ProjectId.make("scratch"),
      workspaceRoot: "/home/user/.t3/scratch",
      isScratch: true,
    });
    const pinned = project("blitzdiff", { pinnedAt: "2026-11-02T00:00:00.000Z" });
    const dupA = project("app-a", { title: "app", workspaceRoot: "/workspace/a/app" });
    const dupB = project("app-b", { title: "app", workspaceRoot: "/workspace/b/app" });
    const regular = project("dsci311");

    const { candidates, selected } = resolveHandoffProjectSelection({
      targetId: target,
      needsProject: true,
      projects: [scratch, regular, archivedOther, dupA, pinned, syncedChoice, archivedChoice, dupB],
      source: { isScratch: false, repositoryIdentity: null },
      projectChoices: [
        {
          id: ProjectId.make("choice-unsynced"),
          title: "t3code",
          workspaceRoot: "/workspace/worktrees/t3code",
        },
        {
          id: syncedChoice.id,
          title: syncedChoice.title,
          workspaceRoot: syncedChoice.workspaceRoot,
        },
        {
          id: archivedChoice.id,
          title: archivedChoice.title,
          workspaceRoot: archivedChoice.workspaceRoot,
        },
      ],
    });

    expect(selected).toBeUndefined();
    expect(candidates.map((candidate) => [candidate.id, candidate.showPath])).toEqual([
      [ProjectId.make("choice-unsynced"), true],
      [syncedChoice.id, true],
      [archivedChoice.id, true],
      [pinned.id, false],
      [regular.id, false],
      [dupA.id, true],
      [dupB.id, true],
      [scratch.id, false],
    ]);
  });

  it("places and preselects scratch first when moving a scratch thread", () => {
    const regular = project("dsci311");
    const scratch = project("Scratch", {
      id: ProjectId.make("scratch"),
      workspaceRoot: "/home/user/.t3/scratch",
      isScratch: true,
    });

    const { candidates, selected } = resolveHandoffProjectSelection({
      targetId: target,
      needsProject: true,
      projects: [regular, scratch],
      source: { isScratch: true, repositoryIdentity: null },
    });

    expect(candidates.map((candidate) => candidate.id)).toEqual([scratch.id, regular.id]);
    expect(selected?.id).toBe(scratch.id);
  });

  it("auto-selects a unique repo match when projectChoices is absent and respects explicit picks", () => {
    const match = project("t3code", {
      repositoryIdentity: { canonicalKey: "github.com/pingdotgg/t3code" },
    });
    const otherProject = project("other");

    const autoSelected = resolveHandoffProjectSelection({
      targetId: target,
      needsProject: true,
      projects: [otherProject, match],
      source: {
        isScratch: false,
        repositoryIdentity: { canonicalKey: "github.com/pingdotgg/t3code" },
      },
    });
    expect(autoSelected.selected?.id).toBe(match.id);

    const explicitPick = resolveHandoffProjectSelection({
      targetId: target,
      needsProject: true,
      projects: [otherProject, match],
      source: {
        isScratch: false,
        repositoryIdentity: { canonicalKey: "github.com/pingdotgg/t3code" },
      },
      picked: { environmentId: target, projectId: otherProject.id },
    });
    expect(explicitPick.selected?.id).toBe(otherProject.id);
  });
});
