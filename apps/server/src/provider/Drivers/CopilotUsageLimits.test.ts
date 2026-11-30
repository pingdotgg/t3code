import { it } from "@effect/vitest";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { expect } from "vite-plus/test";

import {
  attachCopilotUsageLimits,
  copilotQuotaWindows,
  isLegacyCopilotProtocol,
} from "./CopilotUsageLimits.ts";

it("only retries with the legacy SDK when the CLI advertises protocol 3", () => {
  const mismatch = (version: number) =>
    new Error(
      `SDK protocol version mismatch: SDK supports versions 4-4, but server reports version ${version}. Please update your SDK or server to ensure compatibility.`,
    );
  expect(isLegacyCopilotProtocol(mismatch(3))).toBe(true);
  expect(isLegacyCopilotProtocol(mismatch(2))).toBe(false);
  expect(isLegacyCopilotProtocol(mismatch(30))).toBe(false);
  expect(isLegacyCopilotProtocol(new Error("Account quota request timed out"))).toBe(false);
});

const checkedAt = "2026-09-03T11:00:00.000Z";
const finiteQuota = {
  isUnlimitedEntitlement: false,
  entitlementRequests: 300,
  remainingPercentage: 70.5,
  resetDate: "2026-10-01T02:00:00+02:00",
};

it("maps the SDK's remaining percentage and reset date without inventing allowances", () => {
  expect(
    copilotQuotaWindows({
      premium_interactions: finiteQuota,
      chat: { ...finiteQuota, isUnlimitedEntitlement: true },
      completions: { ...finiteQuota, entitlementRequests: 0 },
      unknown: finiteQuota,
    }),
  ).toEqual([
    {
      id: "copilot:premium_interactions",
      label: "Copilot premium requests",
      kind: "monthly",
      usedPercent: 29.5,
      resetsAt: "2026-10-01T00:00:00.000Z",
    },
  ]);
  expect(
    copilotQuotaWindows({
      premium_interactions: { ...finiteQuota, remainingPercentage: Number.NaN },
      chat: { ...finiteQuota, remainingPercentage: -13, resetDate: "not a date" },
    }),
  ).toEqual([
    {
      id: "copilot:chat",
      label: "Copilot chat requests",
      kind: "monthly",
      usedPercent: 100,
    },
  ]);
});

it.effect(
  "publishes quota independently of readiness, refreshes it, and hides it on sign-out",
  () =>
    Effect.gen(function* () {
      const driver = ProviderDriverKind.make("acpRegistry");
      const ready = {
        driver,
        instanceId: ProviderInstanceId.make("copilot"),
        enabled: true,
        installed: true,
        version: "1.0.117",
        status: "ready",
        auth: { status: "authenticated" },
        models: [],
        skills: [],
        slashCommands: [],
        checkedAt,
        nativeSessions: { canList: true, canLoad: true, canResume: false },
      } satisfies ServerProvider;
      const current = yield* Ref.make<ServerProvider>(ready);
      const originals = yield* PubSub.unbounded<ServerProvider>();
      const snapshot: ManagedServerProvider = {
        getSnapshot: Ref.get(current),
        refresh: Ref.get(current),
        resolveMaintenance: () =>
          Effect.succeed(
            makeManualOnlyProviderMaintenanceCapabilities({
              provider: driver,
              packageName: null,
            }),
          ),
        streamChanges: Stream.fromPubSub(originals),
        applyUsageLimits: () => Effect.void,
      };
      const started = yield* Deferred.make<void>();
      const allowFirst = yield* Deferred.make<void>();
      const calls = yield* Ref.make(0);
      const read = Ref.updateAndGet(calls, (n) => n + 1).pipe(
        Effect.flatMap((n) =>
          (n === 1
            ? Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(allowFirst)))
            : Effect.void
          ).pipe(
            Effect.as({
              checkedAt,
              windows: copilotQuotaWindows({
                premium_interactions: { ...finiteQuota, remainingPercentage: 100 - n },
              }),
            }),
          ),
        ),
      );
      const active = yield* Ref.make(false);
      const wrapped = yield* attachCopilotUsageLimits({ snapshot }, read, Ref.get(active));
      yield* Deferred.await(started);
      expect(yield* wrapped.snapshot.getSnapshot).toEqual(ready);

      const first = yield* wrapped.snapshot.streamChanges.pipe(
        Stream.filter((provider) => provider.usageLimits !== undefined),
        Stream.runHead,
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* TestClock.adjust(0);
      yield* Deferred.succeed(allowFirst, undefined);
      yield* Fiber.join(first);
      expect((yield* wrapped.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent).toBe(1);

      yield* TestClock.adjust("15 seconds");
      expect((yield* wrapped.snapshot.refresh).usageLimits?.windows[0]?.usedPercent).toBe(2);
      expect((yield* wrapped.snapshot.refresh).usageLimits?.windows[0]?.usedPercent).toBe(2);

      yield* TestClock.adjust("5 minutes");
      expect(yield* Ref.get(calls)).toBe(2);
      yield* Ref.set(active, true);
      yield* TestClock.adjust("5 minutes");
      expect((yield* wrapped.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent).toBe(3);

      const signedOut = { ...ready, auth: { status: "unauthenticated" as const } };
      yield* Ref.set(current, signedOut);
      yield* PubSub.publish(originals, signedOut);
      expect((yield* wrapped.snapshot.refresh).usageLimits).toBeUndefined();
      yield* TestClock.adjust("5 minutes");
      expect(yield* Ref.get(calls)).toBe(3);
    }),
);
