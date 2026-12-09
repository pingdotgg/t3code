import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  WS_METHODS,
  type McpAppPagesState,
  type ServerConfig,
  type ServerSettings,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  EnvironmentSupervisor,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import type { RpcSession, WsRpcProtocolClient } from "@t3tools/client-runtime/rpc";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";

import { createMcpAppPagesAtoms } from "./state";

const ALPHA = EnvironmentId.make("alpha");
const BETA = EnvironmentId.make("beta");

const ready = (appId: string): McpAppPagesState => ({
  _tag: "ready",
  server: "executor",
  apps: [{ id: appId, hidden: false, pages: [], rows: [] }],
});

/** Two environments whose servers share one Executor endpoint. */
const makeHarness = Effect.fn("McpAppsTest.makeHarness")(function* (
  answer: (environmentId: EnvironmentId, call: number) => Effect.Effect<McpAppPagesState>,
) {
  const calls = new Map<EnvironmentId, number>();
  const supervisorFor = Effect.fn("McpAppsTest.supervisorFor")(function* (
    environmentId: EnvironmentId,
  ) {
    const client = {
      [WS_METHODS.mcpAppsListPages]: () =>
        Effect.suspend(() => {
          const call = (calls.get(environmentId) ?? 0) + 1;
          calls.set(environmentId, call);
          return answer(environmentId, call);
        }),
    } as unknown as WsRpcProtocolClient;
    const session: RpcSession = {
      client,
      initialConfig: Effect.succeed({} as ServerConfig),
      subscribeServerConfig: () => Stream.never,
      ready: Effect.void,
      probe: Effect.void,
      inboundFrames: Effect.succeed(0),
      awaitingReply: Effect.succeed(false),
      closed: Effect.never,
    };
    return EnvironmentSupervisor.EnvironmentSupervisor.of({
      target: new PrimaryConnectionTarget({
        environmentId,
        label: environmentId,
        httpBaseUrl: "https://executor-host.example.test",
        wsBaseUrl: "wss://executor-host.example.test",
      }),
      state: yield* SubscriptionRef.make<SupervisorConnectionState>({
        ...AVAILABLE_CONNECTION_STATE,
        phase: "connected",
      }),
      session: yield* SubscriptionRef.make(Option.some(session)),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    });
  });
  const supervisors = new Map([
    [ALPHA, yield* supervisorFor(ALPHA)],
    [BETA, yield* supervisorFor(BETA)],
  ]);
  const environments = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (environmentId, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(environmentId)!,
      ),
    followStream: (environmentId, stream) =>
      Stream.provideService(
        stream,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(environmentId)!,
      ),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environments),
      Layer.succeed(EnvironmentQueryStore, null),
    ),
  );
  const settings = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ServerSettings | null>(DEFAULT_SERVER_SETTINGS).pipe(Atom.keepAlive),
  );
  const atoms = createMcpAppPagesAtoms(runtime, settings);
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const pages = (environmentId: EnvironmentId) => atoms.pages({ environmentId, input: {} });
  const appChanged = (environmentId: EnvironmentId) =>
    registry.update(atoms.appChanges(environmentId), (count) => count + 1);
  return {
    registry,
    settings,
    pages,
    appChanged,
    calls: (id: EnvironmentId) => calls.get(id) ?? 0,
  };
});

const settled = (
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<McpAppPagesState, unknown>>,
) =>
  AtomRegistry.toStream(registry, atom).pipe(
    Stream.filterMap((result) =>
      AsyncResult.isSuccess(result) && !result.waiting
        ? Result.succeed(result.value)
        : Result.failVoid,
    ),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

it.effect("re-lists an environment's pages after its settings or one of its apps change", () =>
  Effect.gen(function* () {
    const harness = yield* makeHarness((environmentId, call) =>
      Effect.succeed(ready(`${environmentId}-${call}`)),
    );
    const unmount = harness.registry.mount(harness.pages(ALPHA));
    const listed = () => settled(harness.registry, harness.pages(ALPHA));
    assert.deepStrictEqual(yield* listed(), ready("alpha-1"));
    harness.registry.set(harness.settings(ALPHA), {
      ...DEFAULT_SERVER_SETTINGS,
      mcpAppPages: { server: "executor", hidden: ["old-app"] },
    });
    assert.deepStrictEqual(yield* listed(), ready("alpha-2"));
    harness.appChanged(ALPHA);
    assert.deepStrictEqual(yield* listed(), ready("alpha-3"));
    // Another environment's change does not re-list this one: the next answer is ALPHA's own.
    harness.appChanged(BETA);
    harness.appChanged(ALPHA);
    assert.deepStrictEqual(yield* listed(), ready("alpha-4"));
    assert.strictEqual(harness.calls(ALPHA), 4);
    unmount();
  }).pipe(Effect.scoped),
);
