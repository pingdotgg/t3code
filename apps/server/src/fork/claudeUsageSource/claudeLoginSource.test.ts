import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  type ClaudeSettings,
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type UsageLimitSourceConfig,
  UsageLimitSourceId,
} from "@t3tools/contracts";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import { ClaudeDriver } from "../../provider/Drivers/ClaudeDriver.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";
import { makeProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderHostLive from "../../provider/ProviderHostLive.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "../../provider/ProviderOrchestrationAdapterInfrastructure.ts";
import * as ResetCreditCoordinator from "../../provider/resetCreditCoordinator.ts";
import * as ServerSettings from "../../serverSettings.ts";

// The mock Claude CLI is a script Windows cannot execute.
const windowsHost = HostProcess.Platform.defaultValue() === "win32";

const decodeHubCall = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ url: Schema.String })),
);

const layerTest = ProviderOrchestrationAdapterInfrastructure.layer.pipe(
  Layer.provide(PortScanner.layerTest),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provideMerge(ProviderHostLive.layer),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "claude-login-source-test" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      Layer.provideMerge(ServerSettings.layerTest()),
      Layer.provideMerge(Layer.mock(ServerSecretStore.ServerSecretStore)({})),
      Layer.provideMerge(
        Layer.mock(SecretResolver.SecretResolver)({
          read: (references) => Effect.succeed(references.map(() => undefined)),
          label: (provider) => Effect.succeed(provider),
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
          getEnvironmentId: Effect.succeed(
            EnvironmentId.make("00000000-0000-4000-8000-000000000001"),
          ),
        }),
      ),
      Layer.provideMerge(
        Layer.mock(BackgroundPolicy.BackgroundPolicy)({
          shouldRunScopeWork: () => Effect.succeed(true),
          shouldRunOpportunisticWork: Effect.succeed(true),
        }),
      ),
      Layer.provideMerge(
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
      ),
      Layer.provideMerge(ProviderLatestVersions.layer),
      Layer.provideMerge(McpProviderSessions.layer),
      Layer.provideMerge(ProviderInstallationGate.layer),
      Layer.provideMerge(ModelManifest.layerTest),
      Layer.provideMerge(ResetCreditCoordinator.layerTest),
    ),
  ),
);

const unreadableKey = {
  managementKey: { provider: SecretProviderId.make("vault"), reference: "hub-key" },
};

const redeemClaudeReset = (claim: {
  usageSourceOnly?: boolean;
  noUsageAccess?: boolean;
  revokeAccessBeforeRedeem?: boolean;
  refreshUsageBeforeRedeem?: boolean;
  unreadableLaterSource?: boolean;
  source?: Partial<Pick<UsageLimitSourceConfig, "enabled" | "managementKey">>;
  hub?: {
    accounts: ReadonlyArray<{ email: string; organization_uuid?: string }>;
    listStatus?: number;
    usageStatus?: number;
  };
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const fixtureDir = yield* fs.makeTempDirectoryScoped();
    const claudePath = path.join(fixtureDir, "claude");
    const claudeHomePath = path.join(fixtureDir, "claude-home");
    yield* fs.copyFile(
      yield* path.fromFileUrl(
        new URL("../../provider/testing/ProviderInstanceRegistryLive.fixture.mjs", import.meta.url),
      ),
      claudePath,
    );
    yield* fs.chmod(claudePath, 0o755);
    yield* fs.makeDirectory(claudeHomePath);
    const marker = path.join(claudeHomePath, "redeemed");
    yield* fs.writeFileString(
      path.join(claudeHomePath, ".credentials.json"),
      '{"claudeAiOauth":{"accessToken":"fake-token"}}',
    );
    const accountConfigFile = path.join(claudeHomePath, ".claude.json");
    yield* fs.writeFileString(
      accountConfigFile,
      '{"oauthAccount":{"emailAddress":"test@example.com","organizationUuid":"fake-org"}}',
    );
    let accountConfigReads = 0;
    const trackedFs = {
      ...fs,
      readFileString: (filePath: string, encoding?: string) =>
        Effect.suspend(() => {
          if (filePath === accountConfigFile) accountConfigReads += 1;
          return fs.readFileString(filePath, encoding);
        }),
    };
    const direct: Array<string> = [];
    const viaHub: Array<string> = [];
    let hubRedeemed = false;
    const credits = {
      eligible: true,
      next_grant_id: "grant_a",
      grants: [{ id: "grant_a", resets_left: 1, usable_now: true }],
    };
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        const json = (body: unknown, status = 200) =>
          HttpClientResponse.fromWeb(request, Response.json(body, { status }));
        const url = new URL(request.url);
        if (claim.hub && url.host === "hub.test") {
          if (url.pathname.endsWith("/auth-files")) {
            viaHub.push("auth-files");
            return json(
              {
                files: claim.hub.accounts.map((account, index) => ({
                  id: `${index}.json`,
                  auth_index: `${index}`,
                  provider: "claude",
                  ...account,
                })),
              },
              claim.hub.listStatus,
            );
          }
          if (url.pathname.endsWith("/reset-quota")) {
            viaHub.push("reset-quota");
            return json({});
          }
          const call = decodeHubCall(
            request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
          );
          viaHub.push(call.url);
          if (call.url.endsWith("/reset_rate_limits")) {
            hubRedeemed = true;
            return json({ status_code: 200, body: JSON.stringify({ result: "reset" }) });
          }
          return json({
            status_code: claim.hub.usageStatus ?? 200,
            body: JSON.stringify({
              five_hour: { utilization: hubRedeemed ? 0 : 100, resets_at: null },
              spend: {
                enabled: true,
                used: { amount_minor: 4_631, currency: "USD", exponent: 2 },
                limit: { amount_minor: 50_000, currency: "USD", exponent: 2 },
              },
              cedar_ember: credits,
            }),
          });
        }
        if (url.host === "api.anthropic.com") direct.push(url.pathname);
        if (request.url.endsWith("/api/oauth/usage")) return json({ cedar_ember: credits });
        if (request.url.endsWith("/reset_rate_limits")) {
          yield* fs.writeFileString(marker, "redeemed").pipe(Effect.orDie);
          return json({ result: "reset" });
        }
        return json({ version: "0.0.0" });
      }),
    );
    const instanceId = ProviderInstanceId.make("claude_reset");
    const entry = {
      driver: ProviderDriverKind.make("claudeAgent"),
      enabled: true,
      ...(claim.noUsageAccess ? {} : { usageAccess: "allowed" as const }),
      environment: [
        { name: "T3_CLAUDE_RESET_MARKER", value: marker, sensitive: false },
        ...(claim.usageSourceOnly
          ? [{ name: "T3CODE_CLAUDE_USAGE_SOURCE_ONLY", value: "1", sensitive: false }]
          : []),
      ],
      config: {
        enabled: true,
        binaryPath: claudePath,
        homePath: claudeHomePath,
        customModels: [],
        launchArgs: "",
        autoCompactWindow: "",
        idleCompaction: "default",
      } satisfies ClaudeSettings,
    };
    const { registry, mutator } = yield* makeProviderInstanceRegistry({
      drivers: [ClaudeDriver],
      configMap: { [instanceId]: entry },
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, trackedFs),
      Effect.provideService(HttpClient.HttpClient, client),
      Effect.provide(
        ServerSettings.layerTest(
          claim.hub
            ? {
                usageLimitSources: {
                  [UsageLimitSourceId.make("hub")]: {
                    kind: "cliproxy",
                    url: "http://hub.test",
                    managementKey: "hub-key",
                    enabled: true,
                    ...claim.source,
                  },
                  ...(claim.unreadableLaterSource
                    ? {
                        [UsageLimitSourceId.make("later")]: {
                          kind: "cliproxy",
                          url: "http://later.test",
                          enabled: true,
                          ...unreadableKey,
                        },
                      }
                    : {}),
                },
              }
            : {},
        ),
      ),
    );
    const instance = yield* registry.getInstance(instanceId);
    expect(instance).toBeDefined();
    let before = yield* instance!.snapshot.refresh;
    if (claim.refreshUsageBeforeRedeem) {
      yield* instance!.snapshot.refreshUsage!;
      before = yield* instance!.snapshot.getSnapshot;
    }
    if (claim.revokeAccessBeforeRedeem) {
      yield* mutator.reconcile({
        [instanceId]: { ...entry, usageAccess: "denied" as const },
      });
    }
    const outcome = yield* instance!.consumeResetCredit!(undefined).pipe(Effect.result);
    return {
      before,
      outcome,
      after: yield* instance!.snapshot.getSnapshot,
      direct,
      viaHub,
      accountConfigReads,
    };
  }).pipe(
    // macOS logins live in the Keychain, where resets are never read.
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provide(layerTest),
  );

describe("Claude logins held by a usage source", () => {
  it.live.skipIf(windowsHost)("reads Claude directly when no usage source holds the login", () =>
    Effect.gen(function* () {
      const { before, outcome, after, direct, viaHub } = yield* redeemClaudeReset({
        hub: {
          accounts: [
            { email: "test@example.com", organization_uuid: "other-org" },
            { email: "test@example.com" },
          ],
        },
      });
      expect(before.usageLimits?.windows[0]?.usedPercent).toBe(100);
      expect(before.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
      expect(outcome).toMatchObject({ _tag: "Success", success: "reset" });
      expect(after.usageLimits?.windows[0]?.usedPercent).toBe(0);
      expect(direct).toContain("/api/organizations/fake-org/reset_rate_limits");
      expect(viaHub.every((call) => call === "auth-files")).toBe(true);
      for (const source of [{ enabled: false }, { managementKey: "" }]) {
        const skipped = yield* redeemClaudeReset({
          source,
          hub: { accounts: [{ email: "test@example.com", organization_uuid: "fake-org" }] },
        });
        expect(skipped.outcome).toMatchObject({ _tag: "Success", success: "reset" });
        expect(skipped.viaHub).toEqual([]);
      }
    }),
  );

  it.live.skipIf(windowsHost)("reads and redeems the login only through that source", () =>
    Effect.gen(function* () {
      for (const unreadableLaterSource of [false, true]) {
        const { before, outcome, after, direct, viaHub } = yield* redeemClaudeReset({
          unreadableLaterSource,
          hub: { accounts: [{ email: "TEST@example.com", organization_uuid: "fake-org" }] },
        });
        expect(before.usageLimits?.windows[0]?.usedPercent).toBe(100);
        expect(before.usageLimits?.windows.map((window) => window.id)).toContain("monthly_spend");
        expect(before.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
        expect(outcome).toMatchObject({ _tag: "Success", success: "reset" });
        expect(after.usageLimits?.windows[0]?.usedPercent).toBe(0);
        expect(direct).toEqual([]);
        expect(viaHub).toContain(
          "https://api.anthropic.com/api/organizations/fake-org/reset_rate_limits",
        );
        expect(viaHub).toContain("reset-quota");
      }
    }),
  );

  it.live.skipIf(windowsHost)(
    "never reads Claude directly for a login no source holds when sources are required",
    () =>
      Effect.gen(function* () {
        for (const hub of [undefined, { accounts: [{ email: "test@example.com" }] }]) {
          const { before, outcome, direct } = yield* redeemClaudeReset({
            usageSourceOnly: true,
            ...(hub ? { hub } : {}),
          });
          expect(before.usageLimits?.unavailable).toMatchObject({
            reason: "probeFailed",
            message: "No usage source holds this Claude login.",
          });
          expect(outcome).toMatchObject({ _tag: "Success", success: "noCredit" });
          expect(direct).toEqual([]);
        }
      }),
  );

  it.live.skipIf(windowsHost)("shows a usage source failure instead of reading Claude", () =>
    Effect.gen(function* () {
      for (const { source, ...failure } of [
        { usageStatus: 503 },
        { listStatus: 500 },
        { source: unreadableKey },
      ]) {
        const { before, outcome, direct } = yield* redeemClaudeReset({
          ...(source ? { source } : {}),
          hub: {
            accounts: [{ email: "test@example.com", organization_uuid: "fake-org" }],
            ...failure,
          },
        });
        expect(before.usageLimits?.unavailable).toMatchObject({
          reason: "probeFailed",
          message: expect.any(String),
        });
        expect(before.usageLimits?.resetCredits).toBeUndefined();
        expect(outcome).toMatchObject({ _tag: "Success", success: "noCredit" });
        expect(direct).toEqual([]);
      }
    }),
  );

  it.live.skipIf(windowsHost)(
    "reads, refreshes usage, and redeems through a matching source even without usage access",
    () =>
      Effect.gen(function* () {
        const { before, outcome, after, direct, viaHub } = yield* redeemClaudeReset({
          noUsageAccess: true,
          usageSourceOnly: true,
          refreshUsageBeforeRedeem: true,
          hub: { accounts: [{ email: "test@example.com", organization_uuid: "fake-org" }] },
        });
        expect(before.usageLimits?.windows[0]?.usedPercent).toBe(100);
        expect(before.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
        expect(outcome).toMatchObject({ _tag: "Success", success: "reset" });
        expect(after.usageLimits?.windows[0]?.usedPercent).toBe(0);
        expect(direct).toEqual([]);
        expect(viaHub).toContain(
          "https://api.anthropic.com/api/organizations/fake-org/reset_rate_limits",
        );
      }),
  );

  it.live.skipIf(windowsHost)(
    "refuses direct reset-credit reads and redemptions when usage access is off or revoked",
    () =>
      Effect.gen(function* () {
        const denied = yield* redeemClaudeReset({
          noUsageAccess: true,
          refreshUsageBeforeRedeem: true,
        });
        expect(denied.before.usageLimits?.resetCredits).toBeUndefined();
        expect(denied.outcome).toMatchObject({ _tag: "Success", success: "noCredit" });
        expect(denied.direct).toEqual([]);
        expect(denied.accountConfigReads).toBe(0);

        const revoked = yield* redeemClaudeReset({ revokeAccessBeforeRedeem: true });
        expect(revoked.before.usageLimits?.resetCredits?.nextCreditId).toBe("grant_a");
        expect(revoked.outcome._tag).toBe("Failure");
        expect(revoked.direct).not.toContain("/api/organizations/fake-org/reset_rate_limits");
      }),
  );
});
