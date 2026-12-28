import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as TestClock from "effect/testing/TestClock";

import { CopilotSettings } from "../settings.ts";
import { CopilotDriver } from "./driver.ts";
import { COPILOT_TEST_LAYER, FakeCopilotRuntime } from "./fakeCopilotSdk.ts";
import { CopilotSdk, CopilotSdkError, type CopilotClientHandle } from "./sdk.ts";
import { checkCopilotUsageLimits } from "./status.ts";

const defaultSettings = Schema.decodeSync(CopilotSettings)({});
const enabledSettings = Schema.decodeSync(CopilotSettings)({ enabled: true });

const driverLayer = Layer.mergeAll(
  ProviderLatestVersions.layer,
  TestProviderHost.layer(),
  Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({}))),
    ),
  ),
).pipe(Layer.provideMerge(COPILOT_TEST_LAYER));

it.layer(driverLayer)("GitHub Copilot lightweight usage limits", (it) => {
  it.effect("checkCopilotUsageLimits calls quota, account, and auth in parallel", () =>
    Effect.gen(function* () {
      const quotaStarted = Deferred.makeUnsafe<void>();
      const accountStarted = Deferred.makeUnsafe<void>();
      const authStarted = Deferred.makeUnsafe<void>();
      const releaseAll = Promise.withResolvers<void>();
      const runtime = new FakeCopilotRuntime();
      const failUnexpected = (name: string) => async (): Promise<never> => {
        throw new Error(`unexpected ${name} call during lightweight usage probe`);
      };
      const client: CopilotClientHandle = {
        ...runtime.client,
        version: failUnexpected("version"),
        ownModels: failUnexpected("ownModels"),
        models: failUnexpected("models"),
        autoTiers: failUnexpected("autoTiers"),
        skills: failUnexpected("skills"),
        agents: failUnexpected("agents"),
        auth: async () => {
          Deferred.doneUnsafe(authStarted, Effect.void);
          await releaseAll.promise;
          return {
            isAuthenticated: true,
            authType: "user",
            login: "octocat",
          };
        },
        quota: async () => {
          Deferred.doneUnsafe(quotaStarted, Effect.void);
          await releaseAll.promise;
          return {
            quotaSnapshots: {
              premium_interactions: {
                entitlementRequests: 300,
                usedRequests: 120,
                remainingPercentage: 60,
                overage: 0,
                overageAllowedWithExhaustedQuota: false,
                usageAllowedWithExhaustedQuota: false,
                isUnlimitedEntitlement: false,
                resetDate: "2027-02-01T00:00:00.000Z",
              },
            },
          };
        },
        account: async () => {
          Deferred.doneUnsafe(accountStarted, Effect.void);
          await releaseAll.promise;
          return {
            plan: "individual_pro",
            quotaReset: "2027-02-01T00:00:00.000Z",
            chatEnabled: true,
            canSignUp: false,
          };
        },
      };

      const fiber = yield* checkCopilotUsageLimits(enabledSettings, {}, "/tmp").pipe(
        Effect.provideService(CopilotSdk, { open: () => Effect.succeed(client) }),
        Effect.forkChild,
      );
      yield* Deferred.await(quotaStarted);
      yield* Deferred.await(accountStarted);
      yield* Deferred.await(authStarted);
      releaseAll.resolve();
      const result = yield* Fiber.join(fiber);

      assert.isDefined(result);
      assert.isTrue(result !== undefined && "usageLimits" in result);
      if (result !== undefined && "usageLimits" in result) {
        assert.strictEqual(result.auth?.label, "Copilot Pro+");
        assert.strictEqual(result.auth?.email, "octocat");
        assert.strictEqual(result.usageLimits?.windows[0]?.id, "premium_interactions");
        assert.strictEqual(result.usageLimits?.windows[0]?.usedPercent, 40);
      }
    }),
  );

  it.effect(
    "checkCopilotUsageLimits returns undefined when auth.status is unauthenticated and reports account login in auth.email",
    () =>
      Effect.gen(function* () {
        const runtime = new FakeCopilotRuntime();
        const quotaResponse = {
          quotaSnapshots: {
            premium_interactions: {
              entitlementRequests: 300,
              usedRequests: 90,
              remainingPercentage: 70,
              overage: 0,
              overageAllowedWithExhaustedQuota: false,
              usageAllowedWithExhaustedQuota: false,
              isUnlimitedEntitlement: false,
              resetDate: "2027-02-01T00:00:00.000Z",
            },
          },
        };

        const unauthenticatedClient: CopilotClientHandle = {
          ...runtime.client,
          auth: async () => ({ isAuthenticated: false, authType: "user" }),
          quota: async () => quotaResponse,
          account: async () => ({
            plan: "individual",
            quotaReset: "2027-02-01T00:00:00.000Z",
            chatEnabled: true,
            canSignUp: false,
          }),
        };
        const unauthenticated = yield* checkCopilotUsageLimits(enabledSettings, {}, "/tmp").pipe(
          Effect.provideService(CopilotSdk, { open: () => Effect.succeed(unauthenticatedClient) }),
        );
        assert.isUndefined(unauthenticated);

        const switchedAccountClient: CopilotClientHandle = {
          ...runtime.client,
          auth: async () => ({
            isAuthenticated: true,
            authType: "user",
            login: "  other-github-user  ",
          }),
          quota: async () => quotaResponse,
          account: async () => ({
            plan: "business",
            quotaReset: "2027-02-01T00:00:00.000Z",
            chatEnabled: true,
            canSignUp: false,
          }),
        };
        const switched = yield* checkCopilotUsageLimits(enabledSettings, {}, "/tmp").pipe(
          Effect.provideService(CopilotSdk, { open: () => Effect.succeed(switchedAccountClient) }),
        );
        assert.isDefined(switched);
        assert.isTrue(switched !== undefined && "usageLimits" in switched);
        if (switched !== undefined && "usageLimits" in switched) {
          assert.strictEqual(switched.auth?.email, "other-github-user");
          assert.strictEqual(switched.auth?.label, "Copilot Business");
          assert.strictEqual(switched.usageLimits?.windows[0]?.usedPercent, 30);
        }
      }),
  );

  it.effect("checkCopilotUsageLimits times out at 8 seconds and handles signed-out accounts", () =>
    Effect.gen(function* () {
      const runtime = new FakeCopilotRuntime();
      const hangingClient: CopilotClientHandle = {
        ...runtime.client,
        quota: () => new Promise(() => {}),
        account: () => new Promise(() => {}),
      };
      const fiber = yield* checkCopilotUsageLimits(enabledSettings, {}, "/tmp").pipe(
        Effect.provideService(CopilotSdk, { open: () => Effect.succeed(hangingClient) }),
        Effect.forkChild,
      );
      yield* TestClock.adjust("7 seconds");
      assert.isUndefined(fiber.pollUnsafe());
      yield* TestClock.adjust("1 second");
      const timedOut = yield* Fiber.join(fiber);
      assert.isDefined(timedOut);
      if (timedOut !== undefined && !("usageLimits" in timedOut)) {
        assert.strictEqual(timedOut.unavailable?.reason, "probeFailed");
      }

      const signedOutClient: CopilotClientHandle = {
        ...runtime.client,
        quota: async () => {
          throw new CopilotSdkError({ operation: "account.getQuota", reason: "not_signed_in" });
        },
      };
      const signedOut = yield* checkCopilotUsageLimits(enabledSettings, {}, "/tmp").pipe(
        Effect.provideService(CopilotSdk, { open: () => Effect.succeed(signedOutClient) }),
      );
      assert.isUndefined(signedOut);
    }),
  );

  it.effect("refreshes quota via checkUsageLimits without probing version, models, or skills", () =>
    Effect.gen(function* () {
      const runtime = new FakeCopilotRuntime();
      const calls: Array<string> = [];
      let remaining = 75;
      const client: CopilotClientHandle = {
        ...runtime.client,
        version: async () => {
          calls.push("version");
          return "1.0.129";
        },
        auth: async () => {
          calls.push("auth");
          return runtime.login;
        },
        ownModels: async () => {
          calls.push("ownModels");
          return [];
        },
        models: async () => {
          calls.push("models");
          return [
            {
              id: "gpt-4.1",
              name: "GPT-4.1",
              capabilities: { limits: { max_prompt_tokens: 128_000 } },
            },
          ];
        },
        autoTiers: async () => {
          calls.push("autoTiers");
          return [];
        },
        skills: async () => {
          calls.push("skills");
          return [];
        },
        agents: async () => {
          calls.push("agents");
          return [];
        },
        quota: async () => {
          calls.push("quota");
          return {
            quotaSnapshots: {
              premium_interactions: {
                entitlementRequests: 300,
                usedRequests: 300 - remaining * 3,
                remainingPercentage: remaining,
                overage: 0,
                overageAllowedWithExhaustedQuota: false,
                usageAllowedWithExhaustedQuota: false,
                isUnlimitedEntitlement: false,
                resetDate: "2027-02-01T00:00:00.000Z",
              },
            },
          };
        },
        account: async () => {
          calls.push("account");
          return {
            plan: "individual",
            quotaReset: "2027-02-01T00:00:00.000Z",
            chatEnabled: true,
            canSignUp: false,
          };
        },
      };

      const instance = yield* CopilotDriver.create({
        instanceId: ProviderInstanceId.make("copilot-fast-usage"),
        displayName: undefined,
        environment: [],
        enabled: true,
        config: defaultSettings,
      }).pipe(Effect.provideService(CopilotSdk, { open: () => Effect.succeed(client) }));

      const ready = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.status === "ready"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Fiber.join(ready);
      assert.strictEqual(
        (yield* instance.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent,
        25,
      );

      calls.length = 0;
      remaining = 45;
      yield* instance.snapshot.refreshUsage!({ fresh: true });
      assert.deepStrictEqual(calls.toSorted(), ["account", "auth", "quota"]);
      assert.strictEqual(
        (yield* instance.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent,
        55,
      );

      // External GitHub account switch is reflected in auth.email on the lightweight refresh.
      runtime.login = { isAuthenticated: true, authType: "user", login: "switched-login" };
      remaining = 10;
      yield* instance.snapshot.refreshUsage!({ fresh: true });
      const switchedSnapshot = yield* instance.snapshot.getSnapshot;
      assert.strictEqual(switchedSnapshot.auth.email, "switched-login");
      assert.strictEqual(switchedSnapshot.usageLimits?.windows[0]?.usedPercent, 90);
    }).pipe(Effect.scoped),
  );
});
