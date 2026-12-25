import { runAtomCommand } from "./runtime.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthSessionState,
} from "@t2code/contracts/auth";
import { EnvironmentId, ProjectId, RunId, ThreadId } from "@t2code/contracts/baseSchemas";
import { WS_METHODS } from "@t2code/contracts/rpc";
import {
  SpaceBlockId,
  SpaceMutationId,
  SpacePageId,
  SpaceReceiptEpoch,
  type SpaceAgentAskInput,
  type SpaceBlocksAppendInput,
  type SpaceCapability,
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
import { createSpacesAgentAtoms } from "./spacesAgent.ts";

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
const thread = ThreadId.make("thread");
const all = {
  version: 2,
  limits: {},
  features: { revisionActors: true, pageSessions: true, agentAsk: true, appendBlocks: true },
} as SpaceCapability;
const none = { version: 2, limits: {}, features: {} } as SpaceCapability;

const ask: SpaceAgentAskInput = {
  environmentId: env,
  requestId: "request",
  pageId: page,
  prompt: "Tighten this",
  action: "improve",
  mode: "edit",
  target: { kind: "new", projectId: ProjectId.make("project") },
  creationSource: "web",
};
const append: SpaceBlocksAppendInput = {
  environmentId: env,
  mutationId: SpaceMutationId.make("m"),
  receiptEpoch: SpaceReceiptEpoch.make("e"),
  pageId: page,
  blocks: [
    {
      id: SpaceBlockId.make("b"),
      parentId: null,
      order: "1",
      version: 1,
      type: "paragraph",
      content: { runs: [] },
    },
  ],
};

const harness = Effect.gen(function* () {
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const stats = { revisions: 0, sessions: 0, asks: 0, appends: 0 };
  const transport = {
    client: {
      [WS_METHODS.spacesPagesRevisions]: (input: { pageId: SpacePageId }) =>
        Effect.sync(() => {
          stats.revisions++;
          return { pageId: input.pageId, revision: 1, entries: [] };
        }),
      [WS_METHODS.spacesPageSessionsList]: () =>
        Effect.sync(() => {
          stats.sessions++;
          return { items: [] };
        }),
      [WS_METHODS.spacesAgentAsk]: () =>
        Effect.sync(() => {
          stats.asks++;
          return {
            status: "sent",
            projectId: "project",
            threadId: thread,
            runId: RunId.make("run"),
          };
        }),
      [WS_METHODS.spacesBlocksAppend]: () =>
        Effect.sync(() => {
          stats.appends++;
          return { status: "saved", mutationId: "m", receiptEpoch: "e", revision: 2 };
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
  const agent = createSpacesAgentAtoms(runtime, { capabilityAtom: () => capability, pageLive });
  return { registry, capability, agent, stats, live, pageLive };
});

describe("spaces agent atoms", () => {
  it.effect("refuses every call without its capability flag", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, agent, stats } = yield* harness;
        registry.mount(capability);
        registry.set(capability, none);

        const revisionsAtom = agent.pageRevisions({
          environmentId: env,
          input: { environmentId: env, pageId: page },
        });
        const sessionsAtom = agent.pageSessions({
          environmentId: env,
          input: { environmentId: env, pageId: page },
        });
        registry.mount(revisionsAtom);
        registry.mount(sessionsAtom);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(registry.get(revisionsAtom)._tag).toBe("Failure");
        expect(registry.get(sessionsAtom)._tag).toBe("Failure");

        const asked = yield* Effect.promise(() =>
          runAtomCommand(registry, agent.askAgent, { environmentId: env, input: ask }),
        );
        const appended = yield* Effect.promise(() =>
          runAtomCommand(registry, agent.appendBlocks, { environmentId: env, input: append }),
        );
        expect(asked._tag).toBe("Failure");
        expect(appended._tag).toBe("Failure");
        expect(stats).toEqual({ revisions: 0, sessions: 0, asks: 0, appends: 0 });
      }),
    ),
  );

  it.effect("sends each call once its flag is on", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, agent, stats } = yield* harness;
        registry.mount(capability);
        const revisionsAtom = agent.pageRevisions({
          environmentId: env,
          input: { environmentId: env, pageId: page },
        });
        registry.mount(revisionsAtom);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(registry.get(revisionsAtom)._tag).toBe("Success");
        const asked = yield* Effect.promise(() =>
          runAtomCommand(registry, agent.askAgent, { environmentId: env, input: ask }),
        );
        const appended = yield* Effect.promise(() =>
          runAtomCommand(registry, agent.appendBlocks, { environmentId: env, input: append }),
        );
        expect(asked._tag).toBe("Success");
        expect(appended._tag).toBe("Success");
        expect(stats.asks).toBe(1);
        expect(stats.appends).toBe(1);
      }),
    ),
  );

  it.effect("refreshes revisions on this page's live signal and not on another page's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, agent, stats, pageLive } = yield* harness;
        registry.mount(capability);
        const atom = agent.pageRevisions({
          environmentId: env,
          input: { environmentId: env, pageId: page },
        });
        registry.mount(atom);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const before = stats.revisions;
        expect(before).toBeGreaterThan(0);

        registry.update(pageLive(env, otherPage), (signal) => ({
          ...signal,
          changeSeq: signal.changeSeq + 1,
        }));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(stats.revisions).toBe(before);

        registry.update(pageLive(env, page), (signal) => ({
          ...signal,
          changeSeq: signal.changeSeq + 1,
        }));
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(stats.revisions).toBe(before + 1);
      }),
    ),
  );

  it.effect("refreshes a page's sessions after an ask, and the asked thread's too", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, agent, stats } = yield* harness;
        registry.mount(capability);
        const byPage = agent.pageSessions({
          environmentId: env,
          input: { environmentId: env, pageId: page },
        });
        const byOtherPage = agent.pageSessions({
          environmentId: env,
          input: { environmentId: env, pageId: otherPage },
        });
        const byThread = agent.pageSessions({
          environmentId: env,
          input: { environmentId: env, threadId: thread },
        });
        for (const atom of [byPage, byOtherPage, byThread]) registry.mount(atom);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const before = stats.sessions;
        expect(before).toBe(3);

        const asked = yield* Effect.promise(() =>
          runAtomCommand(registry, agent.askAgent, { environmentId: env, input: ask }),
        );
        expect(asked._tag).toBe("Success");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(stats.sessions).toBe(before + 2);
      }),
    ),
  );
});
