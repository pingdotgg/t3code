import { assert, describe, it } from "@effect/vitest";
import { ProviderDriverKind, type ProviderInstallState } from "@t3tools/contracts";
import { resolveLatestProviderVersion } from "@t3tools/provider-core/server/maintenanceResolver";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as Effect from "effect/Effect";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { HttpClient } from "effect/http";

import { withManagedRuntimeRefresh } from "./managedRuntimeRefresh.ts";

const ANTIGRAVITY = ProviderDriverKind.make("antigravity");
const installed = (version: string): ProviderInstallState =>
  ({ phase: "succeeded", installedVersion: "1.5.0", version }) as ProviderInstallState;

describe("withManagedRuntimeRefresh", () => {
  it.effect(
    "has a check refresh the release Antigravity's managed runtime offers, and names it",
    () =>
      Effect.gen(function* () {
        const state = yield* SubscriptionRef.make(installed("1.5.0"));
        let refreshes = 0;
        // As `refreshRelease(true)`: the offered release moves on, whatever the setting. The raw
        // channel can name a release the runtime won't install (a withdrawn one).
        const fetchChannelVersion = Effect.gen(function* () {
          refreshes += 1;
          yield* SubscriptionRef.set(state, installed("1.6.0"));
          return "1.7.0";
        });
        const capabilities = withManagedRuntimeRefresh(
          {
            provider: ANTIGRAVITY,
            packageName: null,
            update: null,
            latestVersion: "1.5.0",
            managedUpdate: { lockKey: "antigravity-managed", run: () => Effect.void },
          },
          { fetchChannelVersion, state: SubscriptionRef.get(state) },
        );

        assert.strictEqual(yield* resolveLatestProviderVersion(capabilities), "1.6.0");
        assert.strictEqual(refreshes, 1);
      }).pipe(
        Effect.provide(ProviderLatestVersions.layer),
        Effect.provideService(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die("The managed runtime asks its installation, not npm")),
        ),
      ),
  );

  it("leaves every other maintenance as it is", () => {
    const pathInstall = {
      provider: ANTIGRAVITY,
      packageName: null,
      update: null,
      managedUpdate: { lockKey: "agy-path", run: () => Effect.void },
    };
    const untouched = withManagedRuntimeRefresh(pathInstall, {
      fetchChannelVersion: Effect.die("not asked"),
      state: Effect.die("not asked"),
    });
    assert.strictEqual(untouched, pathInstall);
  });
});
