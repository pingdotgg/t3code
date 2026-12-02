import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId, type OrchestrationV2ShellSnapshot } from "@t3tools/contracts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { workspaceMissingError } from "../connection/errors.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RpcSession from "../rpc/session.ts";
import { threadKey } from "./entities.ts";
import { v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { runAtomCommand } from "./runtime.ts";
import { createThreadEnvironmentAtoms } from "./threadCommands.ts";
import {
  isOfflineThreadLifecycleDispatchResult,
  setThreadLifecycleOverlay,
  threadLifecycleOverlayAtom,
} from "./threadLifecycleOverlay.ts";
import type { EnvironmentShellState, EnvironmentShellStatus } from "./shell.ts";

const TEST_CRYPTO_LAYER = Layer.succeed(
  SecureRandom.SecureRandom,
  SecureRandom.make((size) => new Uint8Array(size)),
);

const OFFLINE_ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const OFFLINE_THREAD_ID = ThreadId.make("thread-1");
const OFFLINE_TARGET = new PrimaryConnectionTarget({
  environmentId: OFFLINE_ENVIRONMENT_ID,
  label: "kmar33fuo01bi",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

class ThreadStillWorkingError extends Schema.TaggedError<ThreadStillWorkingError>()(
  "ThreadStillWorkingError",
  {
    message: Schema.String,
  },
) {}

const makeOfflineHarness = Effect.fn("makeOfflineHarness")(function* (
  input: {
    readonly run?: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"];
  } = {},
) {
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: OFFLINE_TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make<Option.Option<RpcSession.RpcSession>>(Option.none()),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] =
    input.run ??
    ((_environmentId, effect) =>
      Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor));
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream: (
      _environmentId: typeof OFFLINE_ENVIRONMENT_ID,
      stream: Stream.Stream<unknown, unknown, unknown>,
    ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      TEST_CRYPTO_LAYER,
    ),
  );
  const snapshotAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<OrchestrationV2ShellSnapshot | null>({
      ...v2ShellSnapshot,
      threads: [{ ...v2ThreadShell, id: OFFLINE_THREAD_ID, activeOrderKey: "a" }],
    }),
  );
  const statusAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<EnvironmentShellStatus>("cached"),
  );
  const historyAtom = Atom.family(() =>
    Atom.make<EnvironmentShellState["commandHistory"]>(undefined),
  );
  const commands = createThreadEnvironmentAtoms(runtime, snapshotAtom, statusAtom, historyAtom);
  const registry = AtomRegistry.make();
  registry.mount(commands.snapshotAtom(OFFLINE_ENVIRONMENT_ID));
  return {
    commands,
    registry,
    visibleThreads: () =>
      registry.get(commands.snapshotAtom(OFFLINE_ENVIRONMENT_ID))?.threads ?? [],
  };
});

const failingRun = <E>(error: E): EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] =>
  (() => Effect.fail(error)) as EnvironmentRegistry.EnvironmentRegistry["Service"]["run"];

describe("offline thread.settle", () => {
  it.effect("a settle the outbox queues drops an un-settle still waiting on this device", () =>
    Effect.gen(function* () {
      const harness = yield* makeOfflineHarness();
      const ref = { environmentId: OFFLINE_ENVIRONMENT_ID, threadId: OFFLINE_THREAD_ID };
      setThreadLifecycleOverlay(harness.registry, ref, {
        kind: "unsettled",
        at: "2026-11-25T00:00:00.000Z",
      });
      const result = yield* Effect.promise(() =>
        runAtomCommand(harness.registry, harness.commands.settle, {
          environmentId: OFFLINE_ENVIRONMENT_ID,
          input: { threadId: OFFLINE_THREAD_ID },
        }),
      );

      expect(result._tag).toBe("Success");
      expect(harness.registry.get(threadLifecycleOverlayAtom).get(threadKey(ref))).toBeUndefined();
      expect(harness.visibleThreads()[0]?.settledOverride).toBe("settled");
    }),
  );

  it.effect("parks the thread locally when the environment is not registered", () =>
    Effect.gen(function* () {
      const harness = yield* makeOfflineHarness({
        run: failingRun(
          new EnvironmentRegistry.EnvironmentNotRegisteredError({
            environmentId: OFFLINE_ENVIRONMENT_ID,
          }),
        ),
      });
      const result = yield* Effect.promise(() =>
        runAtomCommand(harness.registry, harness.commands.settle, {
          environmentId: OFFLINE_ENVIRONMENT_ID,
          input: { threadId: OFFLINE_THREAD_ID },
        }),
      );

      expect(result._tag).toBe("Success");
      if (result._tag !== "Success") return;
      expect(isOfflineThreadLifecycleDispatchResult(result.value)).toBe(true);
      expect(
        harness.registry
          .get(threadLifecycleOverlayAtom)
          .get(threadKey({ environmentId: OFFLINE_ENVIRONMENT_ID, threadId: OFFLINE_THREAD_ID }))
          ?.kind,
      ).toBe("settled");
    }),
  );

  it.effect("still reports business-logic settle failures", () =>
    Effect.gen(function* () {
      const harness = yield* makeOfflineHarness({
        run: failingRun(new ThreadStillWorkingError({ message: "Thread is still working." })),
      });
      const result = yield* Effect.promise(() =>
        runAtomCommand(harness.registry, harness.commands.settle, {
          environmentId: OFFLINE_ENVIRONMENT_ID,
          input: { threadId: OFFLINE_THREAD_ID },
        }),
      );

      expect(AsyncResult.isFailure(result)).toBe(true);
      expect(harness.registry.get(threadLifecycleOverlayAtom).size).toBe(0);
    }),
  );
});

describe("offline thread.delete", () => {
  const key = threadKey({ environmentId: OFFLINE_ENVIRONMENT_ID, threadId: OFFLINE_THREAD_ID });

  it.effect("deletes the thread on this device when the environment has no RPC session", () =>
    Effect.gen(function* () {
      const harness = yield* makeOfflineHarness();
      const result = yield* Effect.promise(() =>
        runAtomCommand(harness.registry, harness.commands.delete, {
          environmentId: OFFLINE_ENVIRONMENT_ID,
          input: { threadId: OFFLINE_THREAD_ID },
        }),
      );

      expect(result._tag).toBe("Success");
      if (result._tag !== "Success") return;
      expect(isOfflineThreadLifecycleDispatchResult(result.value)).toBe(true);
      expect(harness.registry.get(threadLifecycleOverlayAtom).get(key)?.kind).toBe("deleted");
      expect(harness.visibleThreads()).toEqual([]);
    }),
  );

  it.effect("deletes the thread on this device when its workspace no longer exists", () =>
    Effect.gen(function* () {
      const harness = yield* makeOfflineHarness({ run: failingRun(workspaceMissingError()) });
      const result = yield* Effect.promise(() =>
        runAtomCommand(harness.registry, harness.commands.delete, {
          environmentId: OFFLINE_ENVIRONMENT_ID,
          input: { threadId: OFFLINE_THREAD_ID },
        }),
      );

      expect(result._tag).toBe("Success");
      if (result._tag !== "Success") return;
      expect(isOfflineThreadLifecycleDispatchResult(result.value)).toBe(true);
      expect(harness.registry.get(threadLifecycleOverlayAtom).get(key)?.kind).toBe("deleted");
    }),
  );
});
