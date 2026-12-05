import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { EnvironmentRpcSubscriptionObserver, request } from "@t3tools/client-runtime/rpc";
import {
  type BackgroundScope,
  type ClientActivityReportInput,
  type EnvironmentId,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schedule from "effect/Schedule";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AppState } from "react-native";

import * as MobileStorage from "../persistence/mobile-storage";
import {
  observeMobileBackgroundActivitySubscription,
  onRetainedMobileBackgroundScopesChange,
  retainedMobileBackgroundScopes,
} from "./background-activity-scopes";

const REPORT_INTERVAL_MS = 75_000;
// Shorter than the interval, so a report that never settles cannot hold up the next one.
const REPORT_TIMEOUT_MS = 15_000;
// Matches server MAX_LEASE_TTL_MS (120s), leaving 45s headroom over REPORT_INTERVAL_MS.
const LEASE_TTL_MS = 120_000;
// Unchanged re-sends within 25s skip while keeping worst-case renewal (25s + 75s) under 120s.
const UNCHANGED_SKIP_WINDOW_MS = 25_000;
const BASELINE_SCOPES: ReadonlyArray<BackgroundScope> = [{ type: "provider-status" }];

interface LastSentReport {
  readonly entry: unknown;
  readonly generation: number | undefined;
  readonly fingerprint: string;
  readonly sentAtMs: number;
}

function reportFingerprint(report: ClientActivityReportInput): string {
  return JSON.stringify([
    report.clientId,
    report.clientKind,
    report.visible,
    report.focused,
    report.recentlyInteracted,
    report.appState,
    report.scopes,
  ]);
}

function normalizeAppState(
  state: string | null | undefined,
): NonNullable<ClientActivityReportInput["appState"]> {
  if (state === "active" || state === "inactive" || state === "background") return state;
  return "unknown";
}

// Control Center, alerts, and the app switcher leave the app on screen as `inactive`.
function isForeground(state: string | null | undefined): boolean {
  return state === "active" || state === "inactive";
}

export const layerObserver = Layer.succeed(
  EnvironmentRpcSubscriptionObserver,
  EnvironmentRpcSubscriptionObserver.of({
    observe: observeMobileBackgroundActivitySubscription,
  }),
);

export const layerReporter = Layer.effectDiscard(
  Effect.gen(function* () {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    const storage = yield* MobileStorage.MobileStorage;
    const layerScope = yield* Effect.scope;
    const clientId = yield* storage.loadOrCreateAgentAwarenessDeviceId.pipe(
      Effect.map((deviceId) => `mobile-${deviceId}`),
      Effect.orElseSucceed(() => "ephemeral-mobile-client"),
    );
    const reportRequests = yield* Queue.sliding<void>(1);
    const requestReport = () => Queue.offerUnsafe(reportRequests, undefined);
    const lastSentByEnvironment = new Map<EnvironmentId, LastSentReport>();
    const stateWatchers = new Map<EnvironmentId, Fiber.Fiber<void, never>>();
    let appState = AppState.currentState;
    const readGeneration = (environmentId: EnvironmentId): Effect.Effect<number | undefined> =>
      typeof registry.state === "function"
        ? registry.state(environmentId).pipe(
            Effect.map((state) => (state.phase === "connected" ? state.generation : undefined)),
            Effect.orElseSucceed(() => undefined),
          )
        : Effect.undefined;

    const syncStateWatchers = Effect.fn("MobileBackgroundActivity.syncStateWatchers")(function* (
      entries: ReadonlyMap<EnvironmentId, unknown>,
    ) {
      for (const [environmentId, fiber] of stateWatchers) {
        if (!entries.has(environmentId)) {
          stateWatchers.delete(environmentId);
          lastSentByEnvironment.delete(environmentId);
          yield* Fiber.interrupt(fiber);
        }
      }
      if (typeof registry.stateChanges !== "function") return;
      for (const environmentId of entries.keys()) {
        if (stateWatchers.has(environmentId)) continue;
        const fiber = yield* registry.stateChanges(environmentId).pipe(
          Stream.runForEach((state) =>
            Effect.sync(() => {
              if (state.phase === "connected") {
                if (lastSentByEnvironment.get(environmentId)?.generation !== state.generation) {
                  lastSentByEnvironment.delete(environmentId);
                  requestReport();
                }
              } else {
                lastSentByEnvironment.delete(environmentId);
              }
            }),
          ),
          Effect.ignoreCause,
          Effect.forkIn(layerScope),
        );
        stateWatchers.set(environmentId, fiber);
      }
    });

    const report = Effect.gen(function* () {
      const observedAtMs = yield* Clock.currentTimeMillis;
      const foreground = isForeground(appState);
      const entries = yield* SubscriptionRef.get(registry.entries);
      for (const environmentId of lastSentByEnvironment.keys()) {
        if (!entries.has(environmentId)) {
          lastSentByEnvironment.delete(environmentId);
        }
      }
      yield* Effect.forEach(
        entries.entries(),
        ([environmentId, entry]) =>
          Effect.gen(function* () {
            const envId = environmentId as EnvironmentId;
            const generation = yield* readGeneration(envId);
            const payload: ClientActivityReportInput = {
              environmentId: envId,
              clientId,
              clientKind: "mobile",
              visible: foreground,
              focused: foreground,
              recentlyInteracted: foreground,
              appState: normalizeAppState(appState),
              scopes: [...BASELINE_SCOPES, ...retainedMobileBackgroundScopes(envId)],
              ttlMs: LEASE_TTL_MS,
              observedAt: DateTime.makeUnsafe(observedAtMs),
            };
            const fingerprint = reportFingerprint(payload);
            const previous = lastSentByEnvironment.get(envId);
            const unchanged =
              previous !== undefined &&
              previous.entry === entry &&
              previous.generation === generation &&
              previous.fingerprint === fingerprint;
            if (
              unchanged &&
              (!foreground || observedAtMs - previous.sentAtMs < UNCHANGED_SKIP_WINDOW_MS)
            ) {
              return;
            }
            yield* (
              registry
                .run(environmentId, request(WS_METHODS.serverReportClientActivity, payload))
                // Not `ignore`: tearing down an environment mid-request interrupts its report,
                // and an interrupt leaking out here would end the reporting loop for good.
                // The timeout covers a live connection that never answers, which would stall it.
                .pipe(
                  Effect.timeout(`${REPORT_TIMEOUT_MS} millis`),
                  Effect.tap(() =>
                    Effect.sync(() => {
                      lastSentByEnvironment.set(envId, {
                        entry,
                        generation,
                        fingerprint,
                        sentAtMs: observedAtMs,
                      });
                    }),
                  ),
                  Effect.ignoreCause,
                )
            );
          }),
        { concurrency: "unbounded", discard: true },
      );
    }).pipe(Effect.withSpan("mobile.backgroundActivity.report"));

    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const removeScopeListener = onRetainedMobileBackgroundScopesChange(requestReport);
        const subscription = AppState.addEventListener("change", (nextState) => {
          const changed = isForeground(appState) !== isForeground(nextState);
          appState = nextState;
          if (changed) requestReport();
        });
        return { removeScopeListener, subscription };
      }),
      ({ removeScopeListener, subscription }) =>
        Effect.sync(() => {
          removeScopeListener();
          subscription.remove();
        }),
    );
    yield* syncStateWatchers(yield* SubscriptionRef.get(registry.entries));
    yield* SubscriptionRef.changes(registry.entries).pipe(
      Stream.runForEach((entries) =>
        syncStateWatchers(entries).pipe(Effect.andThen(Effect.sync(requestReport))),
      ),
      Effect.forkScoped,
    );
    yield* Stream.fromQueue(reportRequests).pipe(
      Stream.debounce("250 millis"),
      Stream.runForEach(() => report),
      Effect.forkScoped,
    );
    yield* Effect.sync(() => {
      if (isForeground(appState)) requestReport();
    }).pipe(Effect.repeat(Schedule.spaced(`${REPORT_INTERVAL_MS} millis`)), Effect.forkScoped);
  }),
);
