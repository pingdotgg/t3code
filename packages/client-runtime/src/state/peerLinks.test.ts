import {
  AuthOrchestrationOperateScope,
  AuthSourceControlWriteScope,
  type AuthEnvironmentScope,
  type AuthSessionState,
  EnvironmentId,
  PeerLinkThreadReadError,
  ProjectId,
  TurnItemId,
  WS_METHODS,
  type OrchestrationV2ThreadHistoryPage,
  type OrchestrationV2ThreadStreamItem,
  type PeerLinkSummary,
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
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import {
  handoffAction,
  handoffProgress,
  handoffProjectSelection,
  handoffTargetMode,
  type HandoffRequestItem,
} from "../handoffRequest.ts";
import type { LinkedThreadView } from "../linkedThread.ts";
import type { RpcSession } from "../rpc/session.ts";
import { v2MessageRow, v2Projection, v2ThreadId } from "./orchestrationV2TestFixtures.ts";
import {
  createPeerLinkEnvironmentAtoms,
  createThreadHandoffEnvironmentAtoms,
  linkThroughRoutes,
} from "./peerLinks.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";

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

describe("thread handoff destination", () => {
  const threadRef = { environmentId: id("source"), threadId: v2ThreadId };
  const destination = {
    environmentId: id("destination"),
    label: "Laptop",
    projectId: null,
    reason: "Add it there first.",
    projectSelectionRequired: true,
    canProvisionProject: true,
  };
  const repository = "git@example.org:org/repo.git";
  const folder = {
    repository,
    workspaceRoot: "/src/repo/apps/web",
    subdirectory: "apps/web",
  };
  const preview = {
    ...folder,
    action: "clone",
    repositoryRoot: "/src/repo",
    projectId: null,
  } as const;
  const item = {
    id: TurnItemId.make("request"),
    environmentId: destination.environmentId,
    projectId: ProjectId.make("suggestion"),
  };
  const selection = handoffProjectSelection({
    threadRef,
    chosen: destination,
    request: { item, toLink: undefined, access: "full-access" },
    projects: [],
  });
  const start = {
    threadId: threadRef.threadId,
    environmentId: destination.environmentId,
    turnItemId: item.id,
  };

  it.effect(
    "checks both scopes on the source before previewing and drops the answer on revocation",
    () =>
      Effect.gen(function* () {
        const check = vi.fn(() => Effect.succeed(preview));
        const supervisor = EnvironmentSupervisor.of({
          target: { environmentId: threadRef.environmentId, label: "Source" },
          session: yield* SubscriptionRef.make(
            Option.some({ client: { [WS_METHODS.threadHandoffPreviewProvision]: check } }),
          ),
        } as unknown as EnvironmentSupervisor["Service"]);
        const runtime = Atom.runtime(
          Layer.succeed(EnvironmentRegistry, {
            run: (source, effect) => {
              expect(source).toBe(threadRef.environmentId);
              return Effect.provideService(effect, EnvironmentSupervisor, supervisor);
            },
          } as EnvironmentRegistry["Service"]),
        );
        const handoff = createThreadHandoffEnvironmentAtoms(runtime);
        const session = createEnvironmentSessionAtoms(runtime).sessionStateAtom(
          threadRef.environmentId,
        );
        const registry = AtomRegistry.make({
          initialValues: [[session, AsyncResult.initial(), { skipInitialRun: true }]],
        });
        yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
        const grant = (...scopes: AuthEnvironmentScope[]) =>
          registry.ensureNode(session).setInitialValue(
            AsyncResult.success<AuthSessionState>({
              authenticated: true,
              auth: {
                policy: "remote-reachable",
                bootstrapMethods: [],
                sessionMethods: [],
                sessionCookieName: "test",
              },
              scopes,
              permissions: scopes,
            }),
          );
        const selected = handoff.previewProvisionAtom(threadRef, destination.environmentId);
        registry.mount(selected);
        const plain = handoff.start.permissionAtom(threadRef.environmentId, start);
        const provision = handoff.start.permissionAtom(threadRef.environmentId, {
          ...start,
          provisionProject: { action: "clone", ...folder },
        });
        grant(AuthOrchestrationOperateScope);
        expect(registry.get(plain)).toBe(true);
        expect(registry.get(provision)).toBe(false);
        expect(registry.get(selected)).toBeNull();
        grant(AuthSourceControlWriteScope);
        expect(registry.get(selected)).toBeNull();
        expect(check).not.toHaveBeenCalled();
        grant(AuthOrchestrationOperateScope, AuthSourceControlWriteScope);
        expect(registry.get(provision)).toBe(true);
        const result = Atom.map(selected, (response) => response ?? AsyncResult.initial());
        expect(yield* AtomRegistry.getResult(registry, result)).toEqual(preview);
        expect(check).toHaveBeenCalledExactlyOnceWith({
          threadId: threadRef.threadId,
          environmentId: destination.environmentId,
        });
        registry.refresh(selected);
        expect(yield* AtomRegistry.getResult(registry, result, { suspendOnWaiting: true })).toEqual(
          preview,
        );
        expect(check).toHaveBeenCalledTimes(2);
        grant(AuthOrchestrationOperateScope);
        expect(registry.get(selected)).toBeNull();
        expect(registry.get(provision)).toBe(false);
      }),
  );

  it("allows cancellation through preparation but never once import is being confirmed", () => {
    const departing = {
      state: "departing",
      handoffId: "move",
      environmentId: destination.environmentId,
      label: destination.label,
    } as const;
    expect(
      handoffProgress({ ...departing, provisionProject: { action: "adopt", ...folder } }).canCancel,
    ).toBe(true);
    expect(handoffProgress({ ...departing, projectId: item.projectId }).canCancel).toBe(true);
    expect(handoffProgress({ ...departing, confirmingImport: true }).canCancel).toBe(false);
  });

  it("waits for the selected machine even with a suggested project or a direct clone path", () => {
    expect(handoffTargetMode({ ...destination, projectSelectionRequired: false })).toBe("project");
    expect(selection.previewTargetId).toBe(destination.environmentId);
    expect(handoffAction(selection, true, AsyncResult.initial()).kind).toBe("disabled");
    expect(
      handoffAction(selection, true, AsyncResult.success(preview, { waiting: true })).kind,
    ).toBe("disabled");
    for (const action of ["clone", "adopt"] as const) {
      const result = handoffAction(selection, true, AsyncResult.success({ ...preview, action }));
      expect(result.kind).toBe("move");
      if (result.kind !== "move") throw new Error("Missing handoff input");
      expect(result.input).toStrictEqual({ ...start, provisionProject: { action, ...folder } });
      expect(result.chooseFolder).toBe(true);
    }
    const projectId = ProjectId.make("found");
    expect(
      handoffAction(
        selection,
        false,
        AsyncResult.success({ ...preview, action: "existing", projectId }),
      ),
    ).toMatchObject({ kind: "move", input: { ...start, projectId } });
  });

  it("keeps the refusal and only offers alternatives that do not provision through the link", () => {
    const refusal = AsyncResult.fail(new Error("Folder is not empty."));
    expect(handoffAction(selection, false, refusal)).toMatchObject({
      kind: "disabled",
      error: "Folder is not empty.",
    });
    expect(handoffAction(selection, true, refusal)).toMatchObject({
      kind: "folder",
      error: "Folder is not empty.",
    });
    expect(handoffAction(selection, false, null).kind).toBe("disabled");
    expect(handoffAction(selection, true, null).kind).toBe("folder");
    const projectId = ProjectId.make("manual");
    const manual = handoffProjectSelection({
      threadRef,
      chosen: {
        ...destination,
        projectChoices: [{ id: projectId, title: "Repo", workspaceRoot: "/other" }],
      },
      projects: [],
      picked: { environmentId: destination.environmentId, projectId },
    });
    expect(manual.previewTargetId).toBeUndefined();
    const result = handoffAction(manual, true, AsyncResult.success(preview));
    if (result.kind !== "move") throw new Error("Missing manual move");
    expect(result.input).toStrictEqual({
      threadId: v2ThreadId,
      environmentId: destination.environmentId,
      projectId,
    });
  });

  it("links before checking a missing project, but still links and moves to a named project", () => {
    const toLink = { environmentId: destination.environmentId, label: destination.label };
    const plan = (requestItem: Pick<HandoffRequestItem, "id" | "environmentId" | "projectId">) =>
      handoffProjectSelection({
        threadRef,
        chosen: undefined,
        request: { item: requestItem, toLink, access: "full-access" },
        projects: [],
      });
    const first = plan({ id: item.id });
    expect(first.previewTargetId).toBeUndefined();
    expect(handoffAction(first, true, AsyncResult.initial()).kind).toBe("link");
    expect(handoffAction(plan(item), true, AsyncResult.initial())).toMatchObject({
      kind: "move",
      input: { ...start, projectId: item.projectId },
    });
  });
});
