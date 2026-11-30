import { EnvironmentRegistry, EnvironmentSupervisor } from "@t3tools/client-runtime/connection";
import type { RpcSession } from "@t3tools/client-runtime/rpc";
import { type ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  layer,
  observeBackgroundActivitySubscription,
  retainedBackgroundScopes,
} from "./backgroundActivityReporter.ts";

describe("wasRecentlyInteracted", () => {
  it.effect("retains an observed subscription until its returned finalizer runs", () =>
    Effect.gen(function* () {
      const environmentId = EnvironmentId.make("environment-observation-test");
      const scope = { type: "vcs-status" as const, cwd: "/repo" };
      const releasePassive = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd, includeRemote: false },
      });
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
      const release = yield* observeBackgroundActivitySubscription({
        environmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: scope.cwd },
      });

      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* releasePassive;
      expect(retainedBackgroundScopes(environmentId)).toEqual([scope]);

      yield* release;
      expect(retainedBackgroundScopes(environmentId)).toEqual([]);
    }),
  );

  it.effect("keeps delimiter-containing environment and scope values distinct", () =>
    Effect.gen(function* () {
      const firstEnvironmentId = EnvironmentId.make("a");
      const secondEnvironmentId = EnvironmentId.make("a:vcs-status:b");
      const releaseFirst = yield* observeBackgroundActivitySubscription({
        environmentId: firstEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "b:vcs-status:c" },
      });
      const releaseSecond = yield* observeBackgroundActivitySubscription({
        environmentId: secondEnvironmentId,
        method: WS_METHODS.subscribeVcsStatus,
        input: { cwd: "c" },
      });

      expect(retainedBackgroundScopes(firstEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "b:vcs-status:c" },
      ]);
      expect(retainedBackgroundScopes(secondEnvironmentId)).toEqual([
        { type: "vcs-status", cwd: "c" },
      ]);

      yield* Effect.all([releaseFirst, releaseSecond]);
    }),
  );
});

describe("layer", () => {
  beforeEach(() => {
    const target = new EventTarget();
    const listeners = {
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
    };
    vi.stubGlobal("window", {
      ...listeners,
      localStorage: { getItem: () => "client", setItem: () => undefined },
    });
    vi.stubGlobal("document", { ...listeners, visibilityState: "visible", hasFocus: () => true });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // As when an environment's connection is torn down while its report is in flight.
  it.effect("keeps reporting after a report is interrupted", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        runIfConnected: () => {
          calls += 1;
          return calls === 1 ? Effect.failCause(Cause.interrupt()) : Effect.succeedNone;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("25 seconds");
      expect(calls).toBe(2);
    }),
  );

  it.effect("keeps reporting after a report never settles", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-reporter-test"), {}]]),
      );
      let calls = 0;
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        runIfConnected: () => {
          calls += 1;
          return calls === 1 ? Effect.never : Effect.succeedNone;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("25 seconds");
      expect(calls).toBe(2);
    }),
  );

  it.effect("skips disconnected environments without recording failed RPC spans", () =>
    Effect.gen(function* () {
      const connectedId = EnvironmentId.make("environment-connected");
      const offlineId = EnvironmentId.make("environment-offline");
      const reported: Array<EnvironmentId | undefined> = [];
      const connectedSession = {
        client: {
          [WS_METHODS.serverReportClientActivity]: (input: ClientActivityReportInput) =>
            Effect.sync(() => {
              reported.push(input.environmentId);
            }),
        },
      } as unknown as RpcSession;
      const supervisors = new Map([
        [
          connectedId,
          {
            target: { environmentId: connectedId, label: "Connected" },
            session: yield* SubscriptionRef.make(Option.some(connectedSession)),
          } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"],
        ],
        [
          offlineId,
          {
            target: { environmentId: offlineId, label: "Offline" },
            session: yield* SubscriptionRef.make(Option.none<RpcSession>()),
          } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"],
        ],
      ]);
      const entries = yield* SubscriptionRef.make(
        new Map([
          [connectedId, {}],
          [offlineId, {}],
        ]),
      );
      const failedSpans: Array<string> = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            if (Exit.isFailure(exit)) {
              failedSpans.push(options.name);
            }
            end(endTime, exit);
          };
          return span;
        },
      });
      const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        environmentId,
        effect,
      ) =>
        Effect.provideService(
          effect,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisors.get(environmentId)!,
        ).pipe(Effect.withSpan("EnvironmentRegistry.run"));
      const runIfConnected: EnvironmentRegistry.EnvironmentRegistry["Service"]["runIfConnected"] = (
        environmentId,
        effect,
      ) =>
        Effect.gen(function* () {
          const supervisor = supervisors.get(environmentId);
          if (supervisor === undefined) return Option.none();
          const session = yield* SubscriptionRef.get(supervisor.session);
          if (Option.isNone(session)) return Option.none();
          return Option.some(
            yield* Effect.provideService(
              effect(session.value),
              EnvironmentSupervisor.EnvironmentSupervisor,
              supervisor,
            ),
          );
        });
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run,
        runIfConnected,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      ).pipe(Effect.withTracer(tracer));
      yield* TestClock.adjust("1 second");

      expect(reported).toEqual([connectedId]);
      expect(failedSpans).toEqual([]);
    }),
  );
});
