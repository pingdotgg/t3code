import {
  AVAILABLE_CONNECTION_STATE,
  EnvironmentRegistry,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { type ClientActivityReportInput, EnvironmentId, WS_METHODS } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

const reports = vi.hoisted((): Array<ClientActivityReportInput> => []);

vi.mock("@t3tools/client-runtime/rpc", async (importOriginal) => {
  const { void: sent } = await import("effect/Effect");
  return {
    ...(await importOriginal<typeof import("@t3tools/client-runtime/rpc")>()),
    request: (_method: string, input: ClientActivityReportInput) => {
      reports.push(input);
      return sent;
    },
  };
});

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
  const channels = new Map<string, Set<FakeBroadcastChannel>>();

  class FakeBroadcastChannel {
    private readonly listeners = new Set<(event: MessageEvent) => void>();
    readonly name: string;

    constructor(name: string) {
      this.name = name;
      let group = channels.get(name);
      if (!group) {
        group = new Set();
        channels.set(name, group);
      }
      group.add(this);
    }

    addEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.add(listener);
    }

    removeEventListener(type: string, listener: (event: MessageEvent) => void) {
      if (type === "message") this.listeners.delete(listener);
    }

    postMessage(data: unknown) {
      for (const peer of channels.get(this.name) ?? []) {
        if (peer === this) continue;
        for (const listener of peer.listeners) {
          listener({ data } as MessageEvent);
        }
      }
    }

    close() {
      channels.get(this.name)?.delete(this);
      this.listeners.clear();
    }
  }

  let windowTarget: EventTarget;
  let documentTarget: EventTarget;
  let visibilityState: "visible" | "hidden";
  let focused: boolean;

  beforeEach(() => {
    reports.length = 0;
    channels.clear();
    windowTarget = new EventTarget();
    documentTarget = new EventTarget();
    visibilityState = "visible";
    focused = true;
    vi.stubGlobal("window", {
      addEventListener: windowTarget.addEventListener.bind(windowTarget),
      removeEventListener: windowTarget.removeEventListener.bind(windowTarget),
      localStorage: { getItem: () => "client", setItem: () => undefined },
    });
    vi.stubGlobal("document", {
      addEventListener: documentTarget.addEventListener.bind(documentTarget),
      removeEventListener: documentTarget.removeEventListener.bind(documentTarget),
      get visibilityState() {
        return visibilityState;
      },
      hasFocus: () => focused,
    });
    vi.stubGlobal("BroadcastChannel", FakeBroadcastChannel);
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
        run: () => {
          calls += 1;
          return calls === 1 ? Effect.failCause(Cause.interrupt()) : Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("75 seconds");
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
        run: () => {
          calls += 1;
          return calls === 1 ? Effect.never : Effect.void;
        },
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);

      yield* TestClock.adjust("75 seconds");
      expect(calls).toBe(2);
    }),
  );

  it.effect(
    "stays within the 120s server lease TTL while cutting 5-minute steady-state TX by >=60%",
    () =>
      Effect.gen(function* () {
        const entries = yield* SubscriptionRef.make(
          new Map([[EnvironmentId.make("environment-steady-test"), {}]]),
        );
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);
        expect(reports[0]?.ttlMs).toBe(120_000);

        // 5 minutes total: 5 reports at 75s intervals vs 13 previously at 25s intervals (61.5% fewer).
        yield* TestClock.adjust("300 seconds");
        expect(reports).toHaveLength(5);
        for (let index = 1; index < reports.length; index += 1) {
          const previousAt = DateTime.toEpochMillis(reports[index - 1]!.observedAt);
          const currentAt = DateTime.toEpochMillis(reports[index]!.observedAt);
          expect(currentAt - previousAt).toBeLessThan(reports[index - 1]!.ttlMs!);
        }
      }),
  );

  it.effect("stops periodic heartbeats while hidden and resumes immediately when visible", () =>
    Effect.gen(function* () {
      const entries = yield* SubscriptionRef.make(
        new Map([[EnvironmentId.make("environment-hidden-test"), {}]]),
      );
      const registry = EnvironmentRegistry.EnvironmentRegistry.of({
        entries,
        run: () => Effect.void,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

      yield* Layer.build(
        layer.pipe(Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry))),
      );
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(1);

      visibilityState = "hidden";
      focused = false;
      documentTarget.dispatchEvent(new Event("visibilitychange"));
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(2);
      expect(reports.at(-1)).toMatchObject({ visible: false, appState: "background" });

      yield* TestClock.adjust("200 seconds");
      expect(reports).toHaveLength(2);

      visibilityState = "visible";
      focused = true;
      documentTarget.dispatchEvent(new Event("visibilitychange"));
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(3);
      expect(reports.at(-1)).toMatchObject({ visible: true, focused: true, appState: "active" });
    }),
  );

  it.effect(
    "skips redundant sends to unchanged environments when another environment changes scope",
    () =>
      Effect.gen(function* () {
        const envA = EnvironmentId.make("environment-scope-a");
        const envB = EnvironmentId.make("environment-scope-b");
        const entries = yield* SubscriptionRef.make(
          new Map([
            [envA, {}],
            [envB, {}],
          ]),
        );
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports.map((report) => report.environmentId)).toEqual([envA, envB]);

        reports.length = 0;
        const release = yield* observeBackgroundActivitySubscription({
          environmentId: envA,
          method: WS_METHODS.subscribeVcsStatus,
          input: { cwd: "/repo-a" },
        });
        yield* TestClock.adjust("1 second");
        expect(reports.map((report) => report.environmentId)).toEqual([envA]);

        yield* release;
      }),
  );

  it.effect(
    "dedupes unfocused visible tabs against a live peer tab and takes over on scope change or release",
    () =>
      Effect.gen(function* () {
        focused = false;
        const environmentId = EnvironmentId.make("environment-peer-test");
        const entries = yield* SubscriptionRef.make(new Map([[environmentId, {}]]));
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);

        const peer = new FakeBroadcastChannel("t3.backgroundActivity");
        peer.postMessage({
          type: "reported",
          peerId: "peer-focused-tab",
          environmentId,
          scopesKey: JSON.stringify([{ type: "provider-status" }]),
          sentAtMs: 70_000,
        });
        yield* TestClock.adjust("75 seconds");
        expect(reports).toHaveLength(1);

        // When the peer moves to different scopes, its server lease drops our scopes; take over now.
        peer.postMessage({
          type: "reported",
          peerId: "peer-focused-tab",
          environmentId,
          scopesKey: JSON.stringify([
            { type: "provider-status" },
            { type: "vcs-status", cwd: "/other-repo" },
          ]),
          sentAtMs: 76_000,
        });
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);

        peer.postMessage({
          type: "reported",
          peerId: "peer-focused-tab",
          environmentId,
          scopesKey: JSON.stringify([{ type: "provider-status" }]),
          sentAtMs: 145_000,
        });
        yield* TestClock.adjust("75 seconds");
        expect(reports).toHaveLength(2);

        peer.postMessage({ type: "released", peerId: "peer-focused-tab" });
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(3);
        peer.close();
      }),
  );

  it.effect(
    "broadcasts per-environment release when a foreground tab hides or drops an environment",
    () =>
      Effect.gen(function* () {
        const envA = EnvironmentId.make("environment-release-a");
        const envB = EnvironmentId.make("environment-release-b");
        const entryA = {};
        const entryB = {};
        const entries = yield* SubscriptionRef.make(
          new Map([
            [envA, entryA],
            [envB, entryB],
          ]),
        );
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          run: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        const peerMessages: Array<unknown> = [];
        const observer = new FakeBroadcastChannel("t3.backgroundActivity");
        observer.addEventListener("message", (event) => {
          peerMessages.push(event.data);
        });

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect([...peerMessages]).toEqual([
          expect.objectContaining({ type: "reported", environmentId: envA }),
          expect.objectContaining({ type: "reported", environmentId: envB }),
        ]);

        // Removing envB releases peer coverage for envB immediately without affecting envA.
        peerMessages.length = 0;
        yield* SubscriptionRef.set(entries, new Map([[envA, entryA]]));
        yield* TestClock.adjust("1 second");
        expect([...peerMessages]).toEqual([
          expect.objectContaining({ type: "released", environmentId: envB }),
        ]);

        // Hiding the tab revokes the server foreground lease and releases peer coverage for envA.
        peerMessages.length = 0;
        visibilityState = "hidden";
        focused = false;
        documentTarget.dispatchEvent(new Event("visibilitychange"));
        yield* TestClock.adjust("1 second");
        expect([...peerMessages]).toEqual([
          expect.objectContaining({ type: "released", environmentId: envA }),
        ]);
        observer.close();
      }),
  );

  it.effect(
    "re-reports immediately on WebSocket reconnect even within the unchanged-skip window",
    () =>
      Effect.gen(function* () {
        const environmentId = EnvironmentId.make("environment-reconnect-web");
        const entries = yield* SubscriptionRef.make(new Map([[environmentId, {}]]));
        const connectionState = yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "connected",
          generation: 1,
        });
        const registry = EnvironmentRegistry.EnvironmentRegistry.of({
          entries,
          state: () => SubscriptionRef.get(connectionState),
          stateChanges: () => SubscriptionRef.changes(connectionState),
          run: () => Effect.void,
        } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);

        yield* Layer.build(
          layer.pipe(
            Layer.provide(Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, registry)),
          ),
        );
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);

        // Drop and reconnect 5s later (well inside the 25s unchanged-skip window).
        yield* TestClock.adjust("5 seconds");
        const backoffState: SupervisorConnectionState = {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "backoff",
          generation: 1,
        };
        const reconnectedState: SupervisorConnectionState = {
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase: "connected",
          generation: 2,
        };
        yield* SubscriptionRef.set(connectionState, backoffState);
        yield* SubscriptionRef.set(connectionState, reconnectedState);
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);
      }),
  );
});
