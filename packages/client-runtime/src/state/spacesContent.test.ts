import { runAtomCommand } from "./runtime.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
} from "@t2code/contracts/auth";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { WS_METHODS } from "@t2code/contracts/rpc";
import {
  SpaceBlockId,
  SpaceMutationId,
  SpacePageId,
  SpaceReceiptEpoch,
  type SpaceCapability,
  type SpacePageRestoreRevisionInput,
} from "@t2code/contracts/spaces";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { vi } from "vite-plus/test";

import { AVAILABLE_CONNECTION_STATE } from "../connection/model.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createSpacesContentAtoms } from "./spacesContent.ts";

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: sessions }),
}));
const operate: AuthSessionState = {
  authenticated: true,
  auth: {
    policy: "remote-reachable",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
  permissions: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
};
const sessions = Atom.family((_id: EnvironmentId) =>
  Atom.make<AsyncResult.AsyncResult<AuthSessionState, string>>(AsyncResult.success(operate)),
);
const env = EnvironmentId.make("target");
const page = SpacePageId.make("page");
const otherPage = SpacePageId.make("other");
const all = {
  version: 2,
  limits: {},
  features: { backlinks: true, pageHistory: true, bookmarks: true },
} as SpaceCapability;
const none = { version: 2, limits: {}, features: {} } as SpaceCapability;

const restore: SpacePageRestoreRevisionInput = {
  environmentId: env,
  mutationId: SpaceMutationId.make("m"),
  receiptEpoch: SpaceReceiptEpoch.make("e"),
  pageId: page,
  revision: 1,
  expectedRevision: 3,
};
const backlinks = (pageId: SpacePageId) => ({
  environmentId: env,
  input: { environmentId: env, pageId },
});
const diff = (pageId: SpacePageId) => ({
  environmentId: env,
  input: { environmentId: env, pageId, fromRevision: 1 },
});
const preview = { environmentId: env, input: { environmentId: env, url: "https://example.com" } };

const harness = Effect.gen(function* () {
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const stats = { backlinks: 0, diffs: 0, restores: 0, previews: 0 };
  const transport = {
    client: {
      [WS_METHODS.spacesPagesBacklinks]: (input: { pageId: SpacePageId }) =>
        Effect.sync(() => {
          stats.backlinks++;
          return { pageId: input.pageId, total: 0, items: [] };
        }),
      [WS_METHODS.spacesPagesRevisionDiff]: (input: { pageId: SpacePageId }) =>
        Effect.sync(() => {
          stats.diffs++;
          return { status: "unavailable", pageId: input.pageId, reason: "expired" };
        }),
      [WS_METHODS.spacesPagesRestoreRevision]: (input: SpacePageRestoreRevisionInput) =>
        Effect.sync(() => {
          stats.restores++;
          return {
            status: "saved",
            mutationId: input.mutationId,
            receiptEpoch: input.receiptEpoch,
            pageId: input.pageId,
            revision: 4,
            restored: 1,
            skipped: 0,
          };
        }),
      [WS_METHODS.spacesBookmarksPreview]: () =>
        Effect.sync(() => {
          stats.previews++;
          return { status: "ok", title: "Example" };
        }),
    },
  } as unknown as RpcSession;
  const supervisor = {
    target: { environmentId: env, label: "destination" },
    session: yield* SubscriptionRef.make(Option.some(transport)),
    state: yield* SubscriptionRef.make({
      ...AVAILABLE_CONNECTION_STATE,
      phase: "connected" as const,
    }),
  } as unknown as EnvironmentSupervisor["Service"];
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry, {
      run: (_id: EnvironmentId, effect: Effect.Effect<unknown>) =>
        Effect.provideService(effect, EnvironmentSupervisor, supervisor),
      followStream: (_id: EnvironmentId, stream: Stream.Stream<unknown, unknown, unknown>) =>
        Stream.provideService(stream, EnvironmentSupervisor, supervisor),
    } as unknown as EnvironmentRegistry["Service"]),
  );
  const capability = Atom.make<SpaceCapability | undefined>(all);
  const live = Atom.family((_key: string) => Atom.make({ changeSeq: 0, resyncSeq: 0 }));
  const pageLive = (environmentId: EnvironmentId, pageId: SpacePageId) =>
    live(`${environmentId}:${pageId}`);
  const content = createSpacesContentAtoms(runtime, { capabilityAtom: () => capability, pageLive });
  return { registry, capability, content, stats, pageLive };
});

describe("spaces content atoms", () => {
  it.effect("refuses every call without its capability flag", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, content, stats } = yield* harness;
        registry.mount(capability);
        registry.set(capability, none);

        const backlinksAtom = content.pageBacklinks(backlinks(page));
        const diffAtom = content.pageRevisionDiff(diff(page));
        registry.mount(backlinksAtom);
        registry.mount(diffAtom);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(registry.get(backlinksAtom)._tag).toBe("Failure");
        expect(registry.get(diffAtom)._tag).toBe("Failure");

        const restored = yield* Effect.promise(() =>
          runAtomCommand(registry, content.restorePageRevision, {
            environmentId: env,
            input: restore,
          }),
        );
        const previewed = yield* Effect.promise(() =>
          runAtomCommand(registry, content.previewBookmark, preview),
        );
        expect(restored._tag).toBe("Failure");
        expect(previewed._tag).toBe("Failure");
        expect(stats).toEqual({ backlinks: 0, diffs: 0, restores: 0, previews: 0 });
      }),
    ),
  );

  it.effect("sends a partial restore only to a server with agentReview", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, content, stats } = yield* harness;
        registry.mount(capability);
        const partial = { ...restore, throughRevision: 2, blockIds: [SpaceBlockId.make("b")] };
        const refused = yield* Effect.promise(() =>
          runAtomCommand(registry, content.restorePageRevision, {
            environmentId: env,
            input: partial,
          }),
        );
        expect(refused._tag).toBe("Failure");
        expect(stats.restores).toBe(0);

        registry.set(capability, {
          version: 2,
          limits: {},
          features: { pageHistory: true, agentReview: true },
        } as SpaceCapability);
        const allowed = yield* Effect.promise(() =>
          runAtomCommand(registry, content.restorePageRevision, {
            environmentId: env,
            input: partial,
          }),
        );
        const whole = yield* Effect.promise(() =>
          runAtomCommand(registry, content.restorePageRevision, {
            environmentId: env,
            input: restore,
          }),
        );
        expect(allowed._tag).toBe("Success");
        expect(whole._tag).toBe("Success");
        expect(stats.restores).toBe(2);
      }),
    ),
  );

  it.effect("keeps each flag separate", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, content, stats } = yield* harness;
        registry.mount(capability);
        registry.set(capability, {
          version: 2,
          limits: {},
          features: { backlinks: true },
        } as SpaceCapability);
        const diffAtom = content.pageRevisionDiff(diff(page));
        registry.mount(diffAtom);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(registry.get(diffAtom)._tag).toBe("Failure");
        const previewed = yield* Effect.promise(() =>
          runAtomCommand(registry, content.previewBookmark, preview),
        );
        expect(previewed._tag).toBe("Failure");
        const backlinksAtom = content.pageBacklinks(backlinks(page));
        registry.mount(backlinksAtom);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(registry.get(backlinksAtom)._tag).toBe("Success");
        expect(stats.backlinks).toBeGreaterThan(0);
        expect({ ...stats, backlinks: 0 }).toEqual({
          backlinks: 0,
          diffs: 0,
          restores: 0,
          previews: 0,
        });
      }),
    ),
  );

  it.effect("sends each call once its flag is on", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, content, stats } = yield* harness;
        registry.mount(capability);
        const backlinksAtom = content.pageBacklinks(backlinks(page));
        const diffAtom = content.pageRevisionDiff(diff(page));
        registry.mount(backlinksAtom);
        registry.mount(diffAtom);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(registry.get(backlinksAtom)._tag).toBe("Success");
        expect(registry.get(diffAtom)._tag).toBe("Success");
        const restored = yield* Effect.promise(() =>
          runAtomCommand(registry, content.restorePageRevision, {
            environmentId: env,
            input: restore,
          }),
        );
        const previewed = yield* Effect.promise(() =>
          runAtomCommand(registry, content.previewBookmark, preview),
        );
        expect(restored._tag).toBe("Success");
        expect(previewed._tag).toBe("Success");
        expect(stats.restores).toBe(1);
        expect(stats.previews).toBe(1);
      }),
    ),
  );

  it.effect("refreshes on this page's live signal and not on another page's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, content, stats, pageLive } = yield* harness;
        registry.mount(capability);
        const backlinksAtom = content.pageBacklinks(backlinks(page));
        const diffAtom = content.pageRevisionDiff(diff(page));
        registry.mount(backlinksAtom);
        registry.mount(diffAtom);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const before = { ...stats };
        expect(before.backlinks).toBeGreaterThan(0);
        expect(before.diffs).toBeGreaterThan(0);

        registry.update(pageLive(env, otherPage), (signal) => ({
          ...signal,
          changeSeq: signal.changeSeq + 1,
        }));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(stats).toEqual(before);

        registry.update(pageLive(env, page), (signal) => ({
          ...signal,
          changeSeq: signal.changeSeq + 1,
        }));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(stats.backlinks).toBe(before.backlinks + 1);
        expect(stats.diffs).toBe(before.diffs + 1);
      }),
    ),
  );

  it.effect("refreshes that page's reads after a restore and no other page's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, content, stats } = yield* harness;
        registry.mount(capability);
        const onPage = content.pageBacklinks(backlinks(page));
        const onOther = content.pageBacklinks(backlinks(otherPage));
        registry.mount(onPage);
        registry.mount(onOther);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const before = stats.backlinks;
        expect(before).toBeGreaterThan(1);

        const restored = yield* Effect.promise(() =>
          runAtomCommand(registry, content.restorePageRevision, {
            environmentId: env,
            input: restore,
          }),
        );
        expect(restored._tag).toBe("Success");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(stats.backlinks).toBe(before + 1);
      }),
    ),
  );
});
