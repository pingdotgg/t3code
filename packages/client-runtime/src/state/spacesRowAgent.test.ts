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
  SpaceDataSourceId,
  SpacePageId,
  SpacePropertyId,
  type SpaceCapability,
  type SpaceRowAgentRunInput,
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
import { createSpacesRowAgentAtoms } from "./spacesRowAgent.ts";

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
const source = SpaceDataSourceId.make("source");
const sibling = SpaceDataSourceId.make("sibling");
const all = {
  version: 2,
  limits: {},
  features: { databaseAgentButtons: true },
} as SpaceCapability;
const none = { version: 2, limits: {}, features: {} } as SpaceCapability;

const run: SpaceRowAgentRunInput = {
  environmentId: env,
  requestId: "request",
  dataSourceId: source,
  pageId: SpacePageId.make("row"),
  propertyId: SpacePropertyId.make("button"),
  target: { kind: "new", projectId: ProjectId.make("project") },
  creationSource: "web",
};
const runsFor = (dataSourceId: SpaceDataSourceId) => ({
  environmentId: env,
  input: { environmentId: env, dataSourceId },
});

const harness = Effect.gen(function* () {
  const registry = AtomRegistry.make();
  yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
  const stats = { listed: 0, runs: 0 };
  const transport = {
    client: {
      [WS_METHODS.spacesDatabasesRowsAgentRuns]: (input: { dataSourceId: SpaceDataSourceId }) =>
        Effect.sync(() => {
          stats.listed++;
          return { dataSourceId: input.dataSourceId, items: [] };
        }),
      [WS_METHODS.spacesAgentRunRow]: () =>
        Effect.sync(() => {
          stats.runs++;
          return {
            status: "sent",
            projectId: ProjectId.make("project"),
            threadId: ThreadId.make("thread"),
            runId: RunId.make("run"),
          };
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
  const live = Atom.family((_key: string) => Atom.make(0));
  const dataSourceLive = (environmentId: EnvironmentId, dataSourceId: SpaceDataSourceId) =>
    live(`${environmentId}:${dataSourceId}`);
  const rowAgent = createSpacesRowAgentAtoms(runtime, {
    capabilityAtom: () => capability,
    dataSourceLive,
  });
  return { registry, capability, rowAgent, stats, dataSourceLive };
});

describe("spaces row agent atoms", () => {
  it.effect("refuses the list and the run without the capability flag", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, rowAgent, stats } = yield* harness;
        registry.mount(capability);
        registry.set(capability, none);
        const list = rowAgent.rowAgentRuns(runsFor(source));
        registry.mount(list);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(registry.get(list)._tag).toBe("Failure");
        const result = yield* Effect.promise(() =>
          runAtomCommand(registry, rowAgent.runRowAgent, { environmentId: env, input: run }),
        );
        expect(result._tag).toBe("Failure");
        expect(stats).toEqual({ listed: 0, runs: 0 });
      }),
    ),
  );

  it.effect("lists and runs once the flag is on", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, rowAgent, stats } = yield* harness;
        registry.mount(capability);
        const list = rowAgent.rowAgentRuns(runsFor(source));
        registry.mount(list);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(registry.get(list)._tag).toBe("Success");
        const result = yield* Effect.promise(() =>
          runAtomCommand(registry, rowAgent.runRowAgent, { environmentId: env, input: run }),
        );
        expect(result._tag).toBe("Success");
        expect(stats.runs).toBe(1);
      }),
    ),
  );

  it.effect("refreshes on that data source's live signal and not on a sibling's", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, rowAgent, stats, dataSourceLive } = yield* harness;
        registry.mount(capability);
        const list = rowAgent.rowAgentRuns(runsFor(source));
        registry.mount(list);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const before = stats.listed;
        expect(before).toBeGreaterThan(0);

        registry.update(dataSourceLive(env, sibling), (count) => count + 1);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(stats.listed).toBe(before);

        registry.update(dataSourceLive(env, source), (count) => count + 1);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(stats.listed).toBe(before + 1);
      }),
    ),
  );

  it.effect("refreshes only the run's data source after a run", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { registry, capability, rowAgent, stats } = yield* harness;
        registry.mount(capability);
        const onSource = rowAgent.rowAgentRuns(runsFor(source));
        const onSibling = rowAgent.rowAgentRuns(runsFor(sibling));
        registry.mount(onSource);
        registry.mount(onSibling);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        const before = stats.listed;
        expect(before).toBe(2);

        yield* Effect.promise(() =>
          runAtomCommand(registry, rowAgent.runRowAgent, { environmentId: env, input: run }),
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        expect(stats.listed).toBe(before + 1);
      }),
    ),
  );
});
