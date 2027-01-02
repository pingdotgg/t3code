import {
  AVAILABLE_CONNECTION_STATE,
  type SupervisorConnectionState,
} from "@t3tools/client-runtime/connection";
import { type ClientActivityReportInput } from "@t3tools/contracts/background";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import {
  observeBackgroundActivitySubscription,
  retainedBackgroundScopes,
  startReporting,
} from "./backgroundActivityReporter.ts";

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

describe("startReporting", () => {
  let windowTarget: EventTarget;
  let documentTarget: EventTarget;
  let visibilityState: "visible" | "hidden";
  let focused: boolean;

  beforeEach(() => {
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
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const environmentId = EnvironmentId.make("environment-reporter-test");
  const registryWith = Effect.fnUntraced(function* (
    report: (payload: ClientActivityReportInput) => Effect.Effect<void>,
  ) {
    const entries = yield* SubscriptionRef.make(new Map([[environmentId, { enabled: true }]]));
    return {
      entries: SubscriptionRef.get(entries),
      entryChanges: SubscriptionRef.changes(entries),
      report: (_: EnvironmentId, payload: ClientActivityReportInput) => report(payload),
    };
  });

  // As when an environment's connection is torn down while its report is in flight.
  it.effect("keeps reporting after a report is interrupted", () =>
    Effect.gen(function* () {
      let calls = 0;
      yield* startReporting(
        yield* registryWith(() => {
          calls += 1;
          return calls === 1 ? Effect.failCause(Cause.interrupt()) : Effect.void;
        }),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);
      // A bounded 2s retry recovers promptly, then the 75s cadence continues.
      yield* TestClock.adjust("2 seconds");
      expect(calls).toBe(2);
      yield* TestClock.adjust("73 seconds");
      expect(calls).toBe(3);
    }),
  );

  it.effect("keeps reporting after a report never settles", () =>
    Effect.gen(function* () {
      let calls = 0;
      yield* startReporting(
        yield* registryWith(() => {
          calls += 1;
          return calls === 1 ? Effect.never : Effect.void;
        }),
      );
      yield* TestClock.adjust("1 second");
      expect(calls).toBe(1);
      // The 15s timeout at 15.25s brings one 2s retry at 17.25s, then the 75.25s heartbeat.
      yield* TestClock.adjust("17 seconds");
      expect(calls).toBe(2);
      yield* TestClock.adjust("58 seconds");
      expect(calls).toBe(3);
    }),
  );

  it.effect("renews a hidden tab's lease within its TTL and reports visibility at once", () =>
    Effect.gen(function* () {
      const reports: Array<ClientActivityReportInput> = [];
      yield* startReporting(
        yield* registryWith((payload) => Effect.sync(() => void reports.push(payload))),
      );
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        clientKind: "web",
        visible: true,
        focused: true,
        appState: "active",
        ttlMs: 120_000,
        scopes: [{ type: "provider-status" }],
      });

      visibilityState = "hidden";
      focused = false;
      documentTarget.dispatchEvent(new Event("visibilitychange"));
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(2);
      expect(reports.at(-1)).toMatchObject({
        visible: false,
        focused: false,
        appState: "background",
      });

      // An unchanged report within 15s is skipped.
      yield* TestClock.adjust("5 seconds");
      windowTarget.dispatchEvent(new Event("blur"));
      yield* TestClock.adjust("1 second");
      expect(reports).toHaveLength(2);

      // Hidden tabs still renew on the 75s cadence, inside the 120s lease.
      yield* TestClock.adjust("225 seconds");
      expect(reports.length).toBeGreaterThanOrEqual(5);
      for (const [index, report] of reports.entries()) {
        const previous = reports[index - 1];
        if (previous === undefined) continue;
        expect(
          DateTime.toEpochMillis(report.observedAt) - DateTime.toEpochMillis(previous.observedAt),
        ).toBeLessThan(120_000);
      }
    }),
  );

  it.effect("reports the web app on a phone as a mobile client, as apps/web (#70434)", () =>
    Effect.gen(function* () {
      vi.stubGlobal("navigator", {
        userAgent:
          "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
        platform: "iPhone",
        maxTouchPoints: 5,
      });
      const reports: Array<ClientActivityReportInput> = [];
      yield* startReporting(
        yield* registryWith((payload) => Effect.sync(() => void reports.push(payload))),
      );
      yield* TestClock.adjust("1 second");
      expect(reports[0]?.clientKind).toBe("mobile");
    }),
  );

  it.effect(
    "skips reports to a disconnected environment and reports once it reconnects, as apps/web (#54638)",
    () =>
      Effect.gen(function* () {
        const reports: Array<ClientActivityReportInput> = [];
        const state = (
          phase: SupervisorConnectionState["phase"],
          generation: number,
        ): SupervisorConnectionState => ({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          phase,
          generation,
        });
        const connection = yield* SubscriptionRef.make(state("connected", 1));
        yield* startReporting({
          ...(yield* registryWith((payload) => Effect.sync(() => void reports.push(payload)))),
          state: () => SubscriptionRef.get(connection),
          stateChanges: () => SubscriptionRef.changes(connection),
        });
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(1);

        yield* SubscriptionRef.set(connection, state("backoff", 1));
        windowTarget.dispatchEvent(new Event("focus"));
        yield* TestClock.adjust("5 seconds");
        expect(reports).toHaveLength(1);

        yield* SubscriptionRef.set(connection, state("connected", 2));
        yield* TestClock.adjust("1 second");
        expect(reports).toHaveLength(2);
      }),
  );
});
