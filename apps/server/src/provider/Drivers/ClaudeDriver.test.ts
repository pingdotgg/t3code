import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";

import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as PortScanner from "../../preview/PortScanner.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ProviderInstallationGate from "../ProviderInstallationGate.ts";
import * as ProviderOrchestrationAdapterInfrastructure from "../ProviderOrchestrationAdapterInfrastructure.ts";
import * as ResetCreditCoordinator from "../resetCreditCoordinator.ts";
import { ClaudeDriver } from "./ClaudeDriver.ts";

const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const TEST_EPOCH = DateTime.makeUnsafe("1970-01-01T00:00:00.000Z");

const layerTest = ProviderOrchestrationAdapterInfrastructure.layer.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provideMerge(PortScanner.layerTest),
  Layer.provideMerge(
    ProviderHostLive.layer.pipe(
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(
        ServerConfig.layerTest(process.cwd(), { prefix: "claude-driver-usage-test" }),
      ),
      Layer.provideMerge(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          ModelManifest.layerTest,
          ServerSettings.layerTest({ enableProviderUpdateChecks: false }),
          Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
            getEnvironmentId: Effect.succeed(
              EnvironmentId.make("00000000-0000-4000-8000-000000000002"),
            ),
          }),
          Layer.succeed(
            BackgroundPolicy.BackgroundPolicy,
            BackgroundPolicy.BackgroundPolicy.of({
              reportClientActivity: () => Effect.void,
              removeRpcClient: () => Effect.void,
              snapshot: Effect.succeed({
                hostPower: {
                  source: "unknown",
                  idle: "unknown",
                  idleSeconds: null,
                  locked: "unknown",
                  suspended: false,
                  onBattery: "unknown",
                  lowPowerMode: "unknown",
                  thermalState: "unknown",
                  stale: true,
                  updatedAt: TEST_EPOCH,
                },
                leases: [],
                activeForegroundLeaseCount: 0,
                activeScopeKeys: [],
                shouldRunOpportunisticWork: false,
                updatedAt: TEST_EPOCH,
              }),
              shouldRunScopeWork: () => Effect.succeed(false),
              shouldRunOpportunisticWork: Effect.succeed(false),
              shouldRunHostWork: Effect.succeed(false),
            }),
          ),
          Layer.succeed(
            ProviderEventLoggers.ProviderEventLoggers,
            ProviderEventLoggers.NoOpProviderEventLoggers,
          ),
          ProviderLatestVersions.layer,
          McpProviderSessions.layer,
          ProviderInstallationGate.layer,
          ResetCreditCoordinator.layerTest,
        ),
      ),
    ),
  ),
);

const writeFakeClaudeCli = Effect.fn("ClaudeDriver.test.writeFakeClaudeCli")(function* (
  dir: string,
  spawnLogPath: string,
  cliUtilization: number,
  gateFile?: string,
  stateFile?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scriptPath = path.join(dir, "claude.mjs");
  const source = [
    "#!/usr/bin/env node",
    'import * as fs from "node:fs";',
    'import * as readline from "node:readline";',
    `const spawnLogPath = ${JSON.stringify(spawnLogPath)};`,
    `const cliUtilization = ${JSON.stringify(cliUtilization)};`,
    `const gateFile = ${JSON.stringify(gateFile ?? null)};`,
    `const stateFile = ${JSON.stringify(stateFile ?? null)};`,
    "const readState = () => {",
    "  if (!stateFile || !fs.existsSync(stateFile)) return {};",
    '  return JSON.parse(fs.readFileSync(stateFile, "utf8"));',
    "};",
    'if (process.argv.includes("--version")) {',
    '  process.stdout.write("2.1.80 (Claude Code)\\n");',
    "  process.exit(0);",
    "}",
    'fs.appendFileSync(spawnLogPath, "probe\\n");',
    "const lines = readline.createInterface({ input: process.stdin });",
    'lines.on("line", (line) => {',
    "  const message = JSON.parse(line);",
    '  if (message.type !== "control_request") return;',
    "  const subtype = message.request?.subtype;",
    "  const state = readState();",
    '  if (subtype === "initialize") {',
    "    if (state.failInitialize) {",
    "      process.exit(1);",
    "    }",
    '    const account = state.account ?? { email: "claude@example.com", subscriptionType: "max", tokenSource: "oauth" };',
    '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { commands: [], agents: [], models: [], output_style: "default", available_output_styles: ["default"], account } } }) + "\\n");',
    "    return;",
    "  }",
    '  if (subtype === "get_usage") {',
    "    const reply = () => {",
    "      if (state.refreshCredentialsFile && state.refreshedToken) {",
    "        fs.writeFileSync(state.refreshCredentialsFile, JSON.stringify({ claudeAiOauth: { accessToken: state.refreshedToken, expiresAt: Date.now() + 3600_000 } }));",
    "      }",
    "      const utilization = state.cliUtilization ?? cliUtilization;",
    '      const subscriptionType = "subscriptionType" in state ? state.subscriptionType : "max";',
    '      process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { subscription_type: subscriptionType, rate_limits_available: true, rate_limits: { five_hour: { utilization, resets_at: "2026-12-01T15:00:00Z" }, seven_day: null, extra_usage: null } } } }) + "\\n");',
    "    };",
    "    if (gateFile) {",
    "      const poll = setInterval(() => {",
    "        if (fs.existsSync(gateFile)) { clearInterval(poll); reply(); }",
    "      }, 10);",
    "    } else { reply(); }",
    "    return;",
    "  }",
    '  if (subtype === "get_settings") {',
    '    process.stdout.write(JSON.stringify({ type: "control_response", response: { subtype: "success", request_id: message.request_id, response: { effective: {}, sources: [] } } }) + "\\n");',
    "    return;",
    "  }",
    "});",
    "const keepAlive = setInterval(() => {}, 1_000);",
    'lines.on("close", () => { clearInterval(keepAlive); process.exit(0); });',
  ].join("\n");
  yield* fs.writeFileString(scriptPath, source);
  yield* fs.chmod(scriptPath, 0o755);
  return scriptPath;
});

describe("ClaudeDriver usage limits fast path", () => {
  it.live.skipIf(windowsHost)(
    "uses a single direct OAuth request with zero CLI spawns when usageAccess is allowed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-fast-" });
        const homePath = path.join(root, "claude-home");
        const spawnLogPath = path.join(root, "spawns.log");
        yield* fs.makeDirectory(homePath);
        yield* fs.writeFileString(
          path.join(homePath, ".credentials.json"),
          JSON.stringify({ claudeAiOauth: { accessToken: "direct-token" } }),
        );
        yield* fs.writeFileString(
          path.join(homePath, ".claude.json"),
          JSON.stringify({
            oauthAccount: { organizationUuid: "org-fast", emailAddress: "claude@example.com" },
          }),
        );
        const binaryPath = yield* writeFakeClaudeCli(root, spawnLogPath, 10);

        const httpCalls: Array<string> = [];
        const client = HttpClient.make((request) => {
          const query = UrlParams.toString(request.urlParams);
          httpCalls.push(`${request.url}?${query}`);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                five_hour: { utilization: 77, resets_at: "2026-12-01T15:00:00Z" },
                seven_day: { utilization: 33, resets_at: "2026-12-07T00:00:00Z" },
                cedar_ember: {
                  eligible: true,
                  next_grant_id: "grant_fast",
                  grants: [{ id: "grant_fast", resets_left: 2, usable_now: true }],
                },
              }),
            ),
          );
        });

        const instance = yield* ClaudeDriver.create({
          instanceId: ProviderInstanceId.make("claude-fast-test"),
          displayName: undefined,
          environment: [],
          enabled: true,
          usageAccess: Effect.succeed(true),
          config: { ...ClaudeDriver.defaultConfig(), enabled: true, binaryPath, homePath },
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));

        const initial = yield* instance.snapshot.refresh;
        expect(initial.auth.status).toBe("authenticated");
        expect(initial.usageLimits?.windows[0]?.usedPercent).toBe(10);

        const spawnsBefore = (yield* fs.readFileString(spawnLogPath)).trim().split("\n").length;
        httpCalls.length = 0;

        yield* instance.snapshot.refreshUsage!({ fresh: true });
        const updated = yield* instance.snapshot.getSnapshot;
        const spawnsAfter = (yield* fs.readFileString(spawnLogPath)).trim().split("\n").length;

        expect(spawnsAfter).toBe(spawnsBefore);
        expect(httpCalls).toEqual(["https://api.anthropic.com/api/oauth/usage?cedar_ember=1"]);
        expect(updated.usageLimits?.windows.map((w) => [w.id, w.usedPercent])).toEqual([
          ["five_hour", 77],
          ["seven_day", 33],
        ]);
        expect(updated.usageLimits?.resetCredits).toMatchObject({
          availableCount: 2,
          nextCreditId: "grant_fast",
        });
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(layerTest),
      ),
  );

  it.live.skipIf(windowsHost)(
    "falls back to CLI and runs reset credits in parallel when direct OAuth fails, and respects usageAccess=false",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-fallback-" });
        const homePath = path.join(root, "claude-home");
        const spawnLogPath = path.join(root, "spawns.log");
        const gateFile = path.join(root, "reset-credits-started");
        yield* fs.makeDirectory(homePath);
        yield* fs.writeFileString(
          path.join(homePath, ".credentials.json"),
          JSON.stringify({ claudeAiOauth: { accessToken: "fallback-token" } }),
        );
        yield* fs.writeFileString(
          path.join(homePath, ".claude.json"),
          JSON.stringify({
            oauthAccount: { organizationUuid: "org-fb", emailAddress: "claude@example.com" },
          }),
        );
        const binaryPath = yield* writeFakeClaudeCli(root, spawnLogPath, 44, gateFile);

        let allowUsageAccess = true;
        const resetStarted = yield* Deferred.make<void>();
        const httpCalls: Array<string> = [];
        const client = HttpClient.make((request) => {
          const query = UrlParams.toString(request.urlParams);
          httpCalls.push(`${request.url}?${query}`);
          if (query === "cedar_ember=1") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, Response.json({}, { status: 401 })),
            );
          }
          // Writing gateFile unblocks the fake CLI's get_usage, proving parallel execution.
          return fs.writeFileString(gateFile, "ok").pipe(
            Effect.orDie,
            Effect.andThen(Deferred.succeed(resetStarted, undefined)),
            Effect.as(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  cedar_ember: {
                    eligible: true,
                    next_grant_id: "grant_par",
                    grants: [{ id: "grant_par", resets_left: 1, usable_now: true }],
                  },
                }),
              ),
            ),
          );
        });

        // Pre-create gateFile for initial refresh, then remove before fallback refreshUsage.
        yield* fs.writeFileString(gateFile, "init");
        const instance = yield* ClaudeDriver.create({
          instanceId: ProviderInstanceId.make("claude-fallback-test"),
          displayName: undefined,
          environment: [],
          enabled: true,
          usageAccess: Effect.sync(() => allowUsageAccess),
          config: { ...ClaudeDriver.defaultConfig(), enabled: true, binaryPath, homePath },
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));
        yield* instance.snapshot.refresh;

        yield* fs.remove(gateFile);
        httpCalls.length = 0;
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        yield* Deferred.await(resetStarted);
        const fallbackSnapshot = yield* instance.snapshot.getSnapshot;
        expect(fallbackSnapshot.usageLimits?.windows[0]?.usedPercent).toBe(44);
        expect(fallbackSnapshot.usageLimits?.resetCredits?.nextCreditId).toBe("grant_par");
        expect(httpCalls).toEqual([
          "https://api.anthropic.com/api/oauth/usage?cedar_ember=1",
          "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1",
        ]);

        // With usageAccess=false, zero HTTP requests may be made.
        allowUsageAccess = false;
        httpCalls.length = 0;
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        expect(httpCalls).toEqual([]);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(layerTest),
      ),
  );

  it.live.skipIf(windowsHost)(
    "falls back to CLI without prefetching reset credits when .claude.json oauthAccount is cleared or missing",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-cleared-account-" });
        const homePath = path.join(root, "claude-home");
        const spawnLogPath = path.join(root, "spawns.log");
        const stateFile = path.join(root, "cli-state.json");
        const accountFile = path.join(homePath, ".claude.json");
        yield* fs.makeDirectory(homePath);
        yield* fs.writeFileString(
          path.join(homePath, ".credentials.json"),
          JSON.stringify({ claudeAiOauth: { accessToken: "stale-oauth-token" } }),
        );
        yield* fs.writeFileString(
          accountFile,
          JSON.stringify({
            oauthAccount: { organizationUuid: "org-fast", emailAddress: "claude@example.com" },
          }),
        );
        const binaryPath = yield* writeFakeClaudeCli(root, spawnLogPath, 10, undefined, stateFile);

        const httpCalls: Array<string> = [];
        const client = HttpClient.make((request) => {
          const query = UrlParams.toString(request.urlParams);
          httpCalls.push(`${request.url}?${query}`);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                five_hour: { utilization: 99, resets_at: "2026-12-01T15:00:00Z" },
              }),
            ),
          );
        });

        const instance = yield* ClaudeDriver.create({
          instanceId: ProviderInstanceId.make("claude-cleared-account-test"),
          displayName: undefined,
          environment: [],
          enabled: true,
          usageAccess: Effect.succeed(true),
          config: { ...ClaudeDriver.defaultConfig(), enabled: true, binaryPath, homePath },
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));

        const initial = yield* instance.snapshot.refresh;
        expect(initial.auth.status).toBe("authenticated");
        expect(initial.auth.email).toBe("claude@example.com");
        expect(initial.auth.workspaceId).toBe("org-fast");

        // Cleared oauthAccount must fail closed: skip direct OAuth AND skip reset-credit prefetch.
        yield* fs.writeFileString(accountFile, JSON.stringify({}));
        yield* fs.writeFileString(
          stateFile,
          JSON.stringify({
            account: { apiKeySource: "ANTHROPIC_API_KEY" },
            subscriptionType: null,
            cliUtilization: 61,
          }),
        );
        const spawnsBeforeCleared = (yield* fs.readFileString(spawnLogPath))
          .trim()
          .split("\n").length;
        httpCalls.length = 0;

        yield* instance.snapshot.refreshUsage!({ fresh: true });
        const afterCleared = yield* instance.snapshot.getSnapshot;
        const spawnsAfterCleared = (yield* fs.readFileString(spawnLogPath))
          .trim()
          .split("\n").length;

        expect(spawnsAfterCleared).toBe(spawnsBeforeCleared + 1);
        expect(httpCalls).toEqual([]);
        expect(afterCleared.usageLimits?.windows[0]?.usedPercent).toBe(61);

        // Missing .claude.json must also fail closed without sending any OAuth HTTP requests.
        yield* fs.remove(accountFile);
        yield* fs.writeFileString(
          stateFile,
          JSON.stringify({
            account: { apiKeySource: "ANTHROPIC_API_KEY" },
            subscriptionType: null,
            cliUtilization: 62,
          }),
        );
        const spawnsBeforeMissing = spawnsAfterCleared;
        httpCalls.length = 0;

        yield* instance.snapshot.refreshUsage!({ fresh: true });
        const afterMissing = yield* instance.snapshot.getSnapshot;
        const spawnsAfterMissing = (yield* fs.readFileString(spawnLogPath))
          .trim()
          .split("\n").length;

        expect(spawnsAfterMissing).toBe(spawnsBeforeMissing + 1);
        expect(httpCalls).toEqual([]);
        expect(afterMissing.usageLimits?.windows[0]?.usedPercent).toBe(62);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(layerTest),
      ),
  );

  it.live.skipIf(windowsHost)(
    "disables direct OAuth and reset-credit prefetch on managed-settings.json overrides or malformed settings.json",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-settings-override-" });
        const homePath = path.join(root, "claude-home");
        const spawnLogPath = path.join(root, "spawns.log");
        const stateFile = path.join(root, "cli-state.json");
        const settingsFile = path.join(homePath, "settings.json");
        const managedSettingsPath = "/etc/claude-code/managed-settings.json";
        yield* fs.makeDirectory(homePath);
        yield* fs.writeFileString(
          path.join(homePath, ".credentials.json"),
          JSON.stringify({ claudeAiOauth: { accessToken: "oauth-token" } }),
        );
        yield* fs.writeFileString(
          path.join(homePath, ".claude.json"),
          JSON.stringify({
            oauthAccount: { organizationUuid: "org-managed", emailAddress: "claude@example.com" },
          }),
        );
        const binaryPath = yield* writeFakeClaudeCli(root, spawnLogPath, 10, undefined, stateFile);

        let managedSettingsContent: string | undefined;
        const wrappedFs: FileSystem.FileSystem = {
          ...fs,
          readFileString: (filePath, encoding) =>
            filePath === managedSettingsPath
              ? managedSettingsContent !== undefined
                ? Effect.succeed(managedSettingsContent)
                : Effect.fail(
                    PlatformError.systemError({
                      _tag: "NotFound",
                      module: "FileSystem",
                      method: "readFileString",
                      pathOrDescriptor: filePath,
                    }),
                  )
              : fs.readFileString(filePath, encoding),
        };

        const httpCalls: Array<string> = [];
        const client = HttpClient.make((request) => {
          const query = UrlParams.toString(request.urlParams);
          httpCalls.push(`${request.url}?${query}`);
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                five_hour: { utilization: 88, resets_at: "2026-12-01T15:00:00Z" },
              }),
            ),
          );
        });

        const instance = yield* ClaudeDriver.create({
          instanceId: ProviderInstanceId.make("claude-managed-settings-test"),
          displayName: undefined,
          environment: [],
          enabled: true,
          usageAccess: Effect.succeed(true),
          config: { ...ClaudeDriver.defaultConfig(), enabled: true, binaryPath, homePath },
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, wrappedFs),
          Effect.provideService(HttpClient.HttpClient, client),
        );

        const initial = yield* instance.snapshot.refresh;
        expect(initial.auth.status).toBe("authenticated");

        const expectCliOnly = Effect.fn("expectCliOnly")(function* (expectedUtilization: number) {
          yield* fs.writeFileString(
            stateFile,
            JSON.stringify({
              account: { apiKeySource: "apiKeyHelper" },
              subscriptionType: null,
              cliUtilization: expectedUtilization,
            }),
          );
          const spawnsBefore = (yield* fs.readFileString(spawnLogPath)).trim().split("\n").length;
          httpCalls.length = 0;

          yield* instance.snapshot.refreshUsage!({ fresh: true });
          const updated = yield* instance.snapshot.getSnapshot;
          const spawnsAfter = (yield* fs.readFileString(spawnLogPath)).trim().split("\n").length;

          expect(spawnsAfter).toBe(spawnsBefore + 1);
          expect(httpCalls).toEqual([]);
          expect(updated.usageLimits?.windows[0]?.usedPercent).toBe(expectedUtilization);
        });

        // 1. managed-settings.json with apiKeyHelper disables direct OAuth + prefetch.
        managedSettingsContent = JSON.stringify({ apiKeyHelper: "/usr/local/bin/get-key" });
        yield* expectCliOnly(71);

        // 2. managed-settings.json with ANTHROPIC_API_KEY disables direct OAuth + prefetch.
        managedSettingsContent = JSON.stringify({ env: { ANTHROPIC_API_KEY: "sk-managed" } });
        yield* expectCliOnly(72);

        // 3. Invalid JSON in user settings.json fails closed.
        managedSettingsContent = undefined;
        yield* fs.writeFileString(settingsFile, "{ invalid json");
        yield* expectCliOnly(73);

        // 4. Non-object JSON in user settings.json fails closed.
        yield* fs.writeFileString(settingsFile, "[]");
        yield* expectCliOnly(74);

        // 5. Once settings are clean again, direct OAuth fast path resumes with zero CLI spawns.
        yield* fs.remove(settingsFile);
        const spawnsBeforeFast = (yield* fs.readFileString(spawnLogPath)).trim().split("\n").length;
        httpCalls.length = 0;
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        const spawnsAfterFast = (yield* fs.readFileString(spawnLogPath)).trim().split("\n").length;
        expect(spawnsAfterFast).toBe(spawnsBeforeFast);
        expect(httpCalls).toEqual(["https://api.anthropic.com/api/oauth/usage?cedar_ember=1"]);
        expect((yield* instance.snapshot.getSnapshot).usageLimits?.windows[0]?.usedPercent).toBe(
          88,
        );
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(layerTest),
      ),
  );

  it.live.skipIf(windowsHost)(
    "does not prefetch reset credits when current auth status is unknown or unauthenticated",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-unauth-prefetch-" });
        const homePath = path.join(root, "claude-home");
        const spawnLogPath = path.join(root, "spawns.log");
        const stateFile = path.join(root, "cli-state.json");
        yield* fs.makeDirectory(homePath);
        yield* fs.writeFileString(
          path.join(homePath, ".credentials.json"),
          JSON.stringify({ claudeAiOauth: { accessToken: "secret-oauth-token" } }),
        );
        yield* fs.writeFileString(
          path.join(homePath, ".claude.json"),
          JSON.stringify({
            oauthAccount: { organizationUuid: "org-unauth", emailAddress: "claude@example.com" },
          }),
        );
        yield* fs.writeFileString(stateFile, JSON.stringify({ failInitialize: true }));
        const binaryPath = yield* writeFakeClaudeCli(root, spawnLogPath, 10, undefined, stateFile);

        const httpCalls: Array<string> = [];
        const client = HttpClient.make((request) => {
          const query = UrlParams.toString(request.urlParams);
          httpCalls.push(`${request.url}?${query}`);
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json({})));
        });

        const instance = yield* ClaudeDriver.create({
          instanceId: ProviderInstanceId.make("claude-unauth-prefetch-test"),
          displayName: undefined,
          environment: [],
          enabled: true,
          usageAccess: Effect.succeed(true),
          config: { ...ClaudeDriver.defaultConfig(), enabled: true, binaryPath, homePath },
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));

        // 1. Unknown auth status (version known, initialize probe failed) must not prefetch.
        const unknownSnapshot = yield* instance.snapshot.refresh;
        expect(unknownSnapshot.installed).toBe(true);
        expect(unknownSnapshot.version).toBe("2.1.80");
        expect(unknownSnapshot.auth.status).toBe("unknown");

        const spawnsBeforeUnknown = (yield* fs.readFileString(spawnLogPath))
          .trim()
          .split("\n").length;
        httpCalls.length = 0;
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        const spawnsAfterUnknown = (yield* fs.readFileString(spawnLogPath))
          .trim()
          .split("\n").length;
        expect(spawnsAfterUnknown).toBeGreaterThan(spawnsBeforeUnknown);
        expect(httpCalls).toEqual([]);

        // 2. Unauthenticated status must not send any OAuth HTTP requests either.
        yield* fs.writeFileString(
          stateFile,
          JSON.stringify({ account: { tokenSource: "none" }, subscriptionType: null }),
        );
        const unauthSnapshot = yield* instance.snapshot.refresh;
        expect(unauthSnapshot.auth.status).toBe("unauthenticated");

        httpCalls.length = 0;
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        expect(httpCalls).toEqual([]);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(layerTest),
      ),
  );

  it.live.skipIf(windowsHost)(
    "skips parallel reset-credit prefetch on an expired OAuth token and reads reset credits after CLI refreshes it",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-claude-expired-token-" });
        const homePath = path.join(root, "claude-home");
        const credsPath = path.join(homePath, ".credentials.json");
        const spawnLogPath = path.join(root, "spawns.log");
        const stateFile = path.join(root, "cli-state.json");
        yield* fs.makeDirectory(homePath);
        yield* fs.writeFileString(
          credsPath,
          JSON.stringify({
            claudeAiOauth: {
              accessToken: "expired-oauth-token",
              expiresAt: "2020-01-01T00:00:00.000Z",
            },
          }),
        );
        yield* fs.writeFileString(
          path.join(homePath, ".claude.json"),
          JSON.stringify({
            oauthAccount: { organizationUuid: "org-exp", emailAddress: "claude@example.com" },
          }),
        );
        yield* fs.writeFileString(
          stateFile,
          JSON.stringify({
            cliUtilization: 42,
            refreshCredentialsFile: credsPath,
            refreshedToken: "fresh-oauth-token",
          }),
        );
        const binaryPath = yield* writeFakeClaudeCli(root, spawnLogPath, 42, undefined, stateFile);

        const seenAuthHeaders: Array<string | undefined> = [];
        const client = HttpClient.make((request) => {
          seenAuthHeaders.push(request.headers.authorization);
          if (request.headers.authorization !== "Bearer fresh-oauth-token") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response("unauthorized", { status: 401 })),
            );
          }
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                cedar_ember: {
                  eligible: true,
                  next_grant_id: "grant-fresh",
                  grants: [
                    {
                      id: "grant-fresh",
                      type: "session",
                      resets_left: 2,
                      usable_now: true,
                      paused: false,
                      ends_at: "2099-01-01T00:00:00.000Z",
                    },
                  ],
                },
              }),
            ),
          );
        });

        const instance = yield* ClaudeDriver.create({
          instanceId: ProviderInstanceId.make("claude-expired-token-test"),
          displayName: undefined,
          environment: [],
          enabled: true,
          usageAccess: Effect.succeed(true),
          config: { ...ClaudeDriver.defaultConfig(), enabled: true, binaryPath, homePath },
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));

        yield* instance.snapshot.refresh;
        seenAuthHeaders.length = 0;

        // Re-expire token right before usage refresh; CLI probe refreshes it to "fresh-oauth-token".
        yield* fs.writeFileString(
          credsPath,
          JSON.stringify({
            claudeAiOauth: {
              accessToken: "expired-oauth-token",
              expiresAt: "2020-01-01T00:00:00.000Z",
            },
          }),
        );
        yield* instance.snapshot.refreshUsage!({ fresh: true });
        const updated = yield* instance.snapshot.getSnapshot;
        expect(updated.usageLimits?.windows[0]?.usedPercent).toBe(42);
        expect(updated.usageLimits?.resetCredits?.availableCount).toBe(2);
        // Must NEVER send the expired token in a doomed parallel 401 prefetch.
        expect(seenAuthHeaders).toEqual(["Bearer fresh-oauth-token"]);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provide(layerTest),
      ),
  );
});
