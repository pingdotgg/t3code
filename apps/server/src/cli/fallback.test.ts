import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthAccessReadScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
} from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CLIENT_CAPABILITIES_QUERY_PARAM,
  HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ServerConfig } from "@t3tools/contracts/server";
import {
  ClientServerSettingsPatch,
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  DEFAULT_SERVER_SETTINGS,
  ServerSettingsUpdateResult,
  type ProviderFallbackPolicy,
  type ServerSettings,
} from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as NetService from "@t3tools/shared/Net";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as TestConsole from "effect/testing/TestConsole";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { runCliWith } from "../binCli.ts";
import { redactServerSettingsForClient } from "../serverSettings.ts";
import { formatFallbackTarget, parseFallbackTarget } from "./fallback.ts";

const encodeConfig = Schema.encodeSync(ServerConfig);
const decodeSettingsPatch = Schema.decodeUnknownSync(ClientServerSettingsPatch);
const encodeSettingsResult = Schema.encodeSync(ServerSettingsUpdateResult);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeClaims = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ scopes: Schema.Array(Schema.String), iat: Schema.Number, exp: Schema.Number }),
  ),
);
const requestSchema = Schema.Struct({
  _tag: Schema.String,
  tag: Schema.optional(Schema.String),
  id: Schema.optional(Schema.Union([Schema.String, Schema.Number])),
  payload: Schema.optional(Schema.Unknown),
});
const decodeRequest = Schema.decodeUnknownSync(Schema.fromJsonString(requestSchema));

const FIXED_TIME = "2026-09-26T00:00:00.000Z";

const runCli = (args: ReadonlyArray<string>) =>
  runCliWith(args, { version: "0.0.0" }).pipe(
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer, FetchHttpClient.layer),
    ),
  );

const makeBaseConfig = (settings: ServerSettings): ServerConfig => ({
  environment: {
    environmentId: EnvironmentId.make("test-env"),
    label: "Test Host",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "test",
    capabilities: { repositoryIdentity: true, connectionProbe: true, usageLimitSources: true },
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test",
  },
  cwd: "/tmp",
  keybindingsConfigPath: "/tmp/keybindings.json",
  keybindings: [],
  issues: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/tmp/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
    otlpLogsEnabled: false,
  },
  settings,
  providers: [
    {
      instanceId: ProviderInstanceId.make("codex"),
      driver: ProviderDriverKind.make("codex"),
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated", email: "dev@example.test" },
      checkedAt: FIXED_TIME,
      models: [],
      slashCommands: [],
      skills: [],
      usageLimits: {
        checkedAt: FIXED_TIME,
        windows: [
          {
            id: "session",
            kind: "session",
            label: "Session",
            usedPercent: 92,
            resetsAt: "2026-09-26T05:00:00.000Z",
          },
        ],
        resetCredits: {
          availableCount: 2,
          nextExpiresAt: "2026-10-01T00:00:00.000Z",
          nextCreditId: "credit-weekly-1",
          options: [
            {
              creditId: "credit-weekly-1",
              label: "Weekly reset",
              description: "Resets weekly allowance",
              availableCount: 2,
              expiresAt: "2026-10-01T00:00:00.000Z",
            },
          ],
        },
      },
    },
  ],
});

const setupMockService = Effect.fn(function* (options?: {
  readonly initialSettings?: Partial<ServerSettings>;
  readonly consumeOutcome?: {
    readonly outcome: "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";
    readonly warning?: string;
  };
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fallback-cli-" });
  let currentSettings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    ...options?.initialSettings,
  };
  const requests: Array<typeof requestSchema.Type> = [];
  const sessions: Array<ReturnType<typeof decodeClaims>> = [];
  const server = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<NodeWS.WebSocketServer>((resolve) => {
          const wsServer: NodeWS.WebSocketServer = new NodeWS.WebSocketServer(
            { port: 0, host: "127.0.0.1" },
            () => resolve(wsServer),
          );
        }),
    ),
    (wsServer) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            for (const client of wsServer.clients) client.terminate();
            wsServer.close(() => resolve());
          }),
      ),
  );

  server.on("connection", (socket, request) => {
    const url = new URL(request.url!, "http://localhost");
    assert.equal(
      url.searchParams.get(ORCHESTRATION_PROTOCOL_QUERY_PARAM),
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    const httpUsageLimitSources =
      url.searchParams
        .get(CLIENT_CAPABILITIES_QUERY_PARAM)
        ?.split(",")
        .includes(HTTP_USAGE_LIMIT_SOURCES_CAPABILITY) ?? false;
    const payload = request.headers.authorization?.slice("Bearer ".length).split(".")[0] ?? "";
    sessions.push(decodeClaims(Buffer.from(payload, "base64url").toString("utf8")));

    socket.on("message", (data) => {
      const rpc = decodeRequest(data.toString());
      requests.push(rpc);
      if (rpc._tag !== "Request") return;

      if (rpc.tag === WS_METHODS.serverGetConfig) {
        socket.send(
          encodeJson({
            _tag: "Exit",
            requestId: rpc.id,
            exit: {
              _tag: "Success",
              value: encodeConfig(makeBaseConfig(currentSettings)),
            },
          }),
        );
        return;
      }

      if (rpc.tag === WS_METHODS.serverUpdateSettings) {
        const body = rpc.payload as { readonly patch: unknown };
        currentSettings = applyServerSettingsPatch(
          currentSettings,
          decodeSettingsPatch(body.patch),
        );
        socket.send(
          encodeJson({
            _tag: "Exit",
            requestId: rpc.id,
            exit: { _tag: "Success", value: encodeSettingsResult(currentSettings) },
          }),
        );
        return;
      }

      if (rpc.tag === WS_METHODS.serverRefreshProviders) {
        socket.send(
          encodeJson({
            _tag: "Exit",
            requestId: rpc.id,
            exit: { _tag: "Success", value: { providers: [] } },
          }),
        );
        return;
      }

      if (rpc.tag === WS_METHODS.subscribeServerConfig) {
        const hubSourceId = UsageLimitSourceId.make("hub-1");
        const snapshotSettings: ServerSettings = {
          ...currentSettings,
          usageLimitSources: {
            [hubSourceId]: {
              kind: "cliproxy",
              enabled: true,
              url: "http://127.0.0.1:9999",
              managementKey: "",
            },
          },
        };
        socket.send(
          encodeJson({
            _tag: "Chunk",
            requestId: rpc.id,
            values: [
              {
                version: 1,
                type: "snapshot",
                config: encodeConfig({
                  ...makeBaseConfig(
                    redactServerSettingsForClient(snapshotSettings, {
                      secretReferences: false,
                      httpUsageLimitSources,
                    }),
                  ),
                }),
              },
              {
                version: 1,
                type: "usageLimitSourcesUpdated",
                payload: {
                  sources: [
                    {
                      id: hubSourceId,
                      kind: "cliproxy",
                      label: "Team Hub",
                      checkedAt: FIXED_TIME,
                      accounts: [
                        {
                          id: "acct-claude",
                          driver: "claudeAgent",
                          email: "claude@example.test",
                          usageLimits: {
                            checkedAt: FIXED_TIME,
                            windows: [
                              {
                                id: "five_hour",
                                kind: "session",
                                label: "5-hour",
                                usedPercent: 100,
                                resetsAt: "2026-09-26T04:00:00.000Z",
                              },
                            ],
                            resetCredits: {
                              availableCount: 1,
                              nextCreditId: "hub-credit-42",
                            },
                          },
                        },
                      ],
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (rpc.tag === WS_METHODS.subscribeAuthAccess) {
        socket.send(
          encodeJson({
            _tag: "Chunk",
            requestId: rpc.id,
            values: [
              {
                version: 1,
                revision: 1,
                type: "snapshot",
                payload: {
                  pairingLinks: [],
                  clientSessions: [
                    {
                      sessionId: "sess-cli-self",
                      subject: "cli",
                      scopes: [AuthOrchestrationReadScope, AuthAccessReadScope],
                      method: "bearer-access-token",
                      client: { label: "t3 fallback devices", deviceType: "bot" },
                      issuedAt: FIXED_TIME,
                      expiresAt: "2026-09-27T00:00:00.000Z",
                      lastConnectedAt: FIXED_TIME,
                      connected: true,
                      current: true,
                    },
                    {
                      sessionId: "sess-phone",
                      subject: "client",
                      scopes: [AuthOrchestrationReadScope],
                      method: "dpop-access-token",
                      client: { label: "iPhone", deviceType: "mobile", os: "iOS" },
                      issuedAt: FIXED_TIME,
                      expiresAt: "2026-09-27T00:00:00.000Z",
                      lastConnectedAt: FIXED_TIME,
                      connected: true,
                      current: false,
                      proofKeyThumbprint: "thumb-phone-1",
                    },
                    {
                      sessionId: "sess-browser-only",
                      subject: "client",
                      scopes: [AuthOrchestrationReadScope],
                      method: "browser-session-cookie",
                      client: { label: "Firefox", deviceType: "desktop", browser: "Firefox" },
                      issuedAt: FIXED_TIME,
                      expiresAt: "2026-09-27T00:00:00.000Z",
                      lastConnectedAt: FIXED_TIME,
                      connected: false,
                      current: false,
                    },
                  ],
                  connectDevices: [
                    {
                      proofKeyThumbprint: "thumb-tablet-2",
                      verificationCode: "ABCD-EFGH",
                      client: { label: "iPad", deviceType: "tablet", os: "iPadOS" },
                      approvedAt: FIXED_TIME,
                    },
                  ],
                },
              },
            ],
          }),
        );
        return;
      }

      if (rpc.tag === WS_METHODS.providerConsumeResetCredit) {
        socket.send(
          encodeJson({
            _tag: "Exit",
            requestId: rpc.id,
            exit: {
              _tag: "Success",
              value: options?.consumeOutcome ?? { outcome: "reset" },
            },
          }),
        );
      }
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP address");
  const stateDir = path.join(baseDir, "userdata");
  yield* fs.makeDirectory(stateDir, { recursive: true });
  yield* fs.writeFileString(
    path.join(stateDir, "server-runtime.json"),
    encodeJson({
      version: 1,
      pid: process.pid,
      port: address.port,
      origin: `http://127.0.0.1:${address.port}`,
      startedAt: FIXED_TIME,
    }),
  );

  return {
    baseDir,
    requests,
    sessions,
    getSettings: () => currentSettings,
  };
});

const testLayer = Layer.mergeAll(NodeServices.layer, TestConsole.layer);

describe("t3 fallback", () => {
  it.effect("parses and formats shorthand and JSON fallback targets with options", () =>
    Effect.gen(function* () {
      const simple = yield* parseFallbackTarget("codex/gpt-5.4");
      assert.deepStrictEqual(simple, {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-5.4",
      });
      assert.equal(formatFallbackTarget(simple), "codex/gpt-5.4");

      const withOptions = yield* parseFallbackTarget(
        "opencode/anthropic/claude-sonnet-4:free,effort=high,fastMode=true,verbose=false",
      );
      assert.deepStrictEqual(withOptions, {
        instanceId: ProviderInstanceId.make("opencode"),
        model: "anthropic/claude-sonnet-4:free",
        options: [
          { id: "effort", value: "high" },
          { id: "fastMode", value: true },
          { id: "verbose", value: false },
        ],
      });
      assert.equal(
        formatFallbackTarget(withOptions),
        "opencode/anthropic/claude-sonnet-4:free,effort=high,fastMode=true,verbose=false",
      );

      const fromJson = yield* parseFallbackTarget(
        '{"instanceId":"claudeAgent","model":"claude-opus-4-6","options":{"effort":"max"}}',
      );
      assert.deepStrictEqual(fromJson, {
        instanceId: ProviderInstanceId.make("claudeAgent"),
        model: "claude-opus-4-6",
        options: [{ id: "effort", value: "max" }],
      });

      const badNoModel = yield* Effect.result(parseFallbackTarget("codex"));
      assert.equal(badNoModel._tag, "Failure");
      const badDuplicateOpt = yield* Effect.result(
        parseFallbackTarget("codex/gpt-5.4,effort=high,effort=low"),
      );
      assert.equal(badDuplicateOpt._tag, "Failure");
    }),
  );

  it.effect("exposes discoverable help for fallback subcommands", () =>
    Effect.gen(function* () {
      yield* runCli(["fallback", "--help"]);
      const output = (yield* TestConsole.logLines).join("\n");
      for (const name of [
        "show",
        "setup",
        "set",
        "disable",
        "reset",
        "devices",
        "quota",
        "redeem-credit",
      ]) {
        assert.include(output, name);
      }
    }).pipe(Effect.provide(TestConsole.layer)),
  );

  it.effect("sets up, reads, updates, disables, and resets service-wide policy over RPC", () =>
    Effect.gen(function* () {
      const service = yield* setupMockService();

      yield* runCli([
        "fallback",
        "setup",
        "--base-dir",
        service.baseDir,
        "--target",
        "codex/gpt-5.4,reasoningEffort=high",
        "--target",
        "claudeAgent/claude-sonnet-4-6,effort=high",
        "--switch-below",
        "10",
        "--min-target",
        "15",
        "--auto-redeem",
        "--include-main-threads",
        "--json",
      ]);

      const setupOut = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly scope: string;
        readonly policy: ProviderFallbackPolicy;
      };
      assert.equal(setupOut.scope, "service");
      assert.equal(setupOut.policy.enabled, true);
      assert.equal(setupOut.policy.switchBelowPercent, 10);
      assert.equal(setupOut.policy.minimumTargetPercent, 15);
      assert.equal(setupOut.policy.autoRedeem, true);
      assert.equal(setupOut.policy.includeMainThreads, true);
      assert.equal(setupOut.policy.order.length, 2);
      assert.deepStrictEqual(service.sessions.at(-1)?.scopes, [
        AuthOrchestrationReadScope,
        AuthProvidersManageScope,
      ]);

      yield* runCli([
        "fallback",
        "set",
        "--base-dir",
        service.baseDir,
        "--no-auto-redeem",
        "--switch-below",
        "8",
        "--json",
      ]);
      const setOut = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly policy: ProviderFallbackPolicy;
      };
      assert.equal(setOut.policy.autoRedeem, false);
      assert.equal(setOut.policy.switchBelowPercent, 8);
      assert.equal(setOut.policy.order.length, 2);

      yield* runCli(["fallback", "disable", "--base-dir", service.baseDir, "--json"]);
      const disabledOut = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly policy: ProviderFallbackPolicy;
      };
      assert.equal(disabledOut.policy.enabled, false);
      assert.equal(disabledOut.policy.order.length, 2);

      yield* runCli(["fallback", "show", "--base-dir", service.baseDir, "--json"]);
      const shown = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly scope: string;
        readonly policy: ProviderFallbackPolicy;
      };
      assert.equal(shown.scope, "service");
      assert.equal(shown.policy.enabled, false);
      assert.equal(shown.policy.switchBelowPercent, 8);

      yield* runCli(["fallback", "reset", "--base-dir", service.baseDir, "--json"]);
      const resetOut = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly policy: ProviderFallbackPolicy;
      };
      assert.deepStrictEqual(resetOut.policy, DEFAULT_PROVIDER_FALLBACK_POLICY);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("supports per-device overrides and returning to inherited default", () =>
    Effect.gen(function* () {
      const service = yield* setupMockService({
        initialSettings: {
          providerFallback: {
            enabled: true,
            order: [{ instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" }],
            switchBelowPercent: 5,
            minimumTargetPercent: 10,
            autoRedeem: true,
            includeMainThreads: false,
          },
        },
      });

      yield* runCli([
        "fallback",
        "show",
        "--base-dir",
        service.baseDir,
        "--device",
        "thumb-phone-1",
        "--json",
      ]);
      const inherited = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly source: string;
        readonly policy: ProviderFallbackPolicy;
      };
      assert.equal(inherited.source, "inherited");
      assert.equal(inherited.policy.switchBelowPercent, 5);

      yield* runCli([
        "fallback",
        "set",
        "--base-dir",
        service.baseDir,
        "--device",
        "thumb-phone-1",
        "--switch-below",
        "20",
        "--include-main-threads",
        "--json",
      ]);
      const overridden = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly source: string;
        readonly deviceKey: string;
        readonly policy: ProviderFallbackPolicy;
      };
      assert.equal(overridden.source, "override");
      assert.equal(overridden.deviceKey, "thumb-phone-1");
      assert.equal(overridden.policy.switchBelowPercent, 20);
      assert.equal(overridden.policy.includeMainThreads, true);
      // Inherited order from service-wide policy is preserved on partial device override.
      assert.equal(overridden.policy.order.length, 1);

      yield* runCli([
        "fallback",
        "reset",
        "--base-dir",
        service.baseDir,
        "--device",
        "thumb-phone-1",
        "--json",
      ]);
      const cleared = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly source: string;
        readonly override: ProviderFallbackPolicy | null;
        readonly policy: ProviderFallbackPolicy;
      };
      assert.equal(cleared.source, "inherited");
      assert.equal(cleared.override, null);
      assert.equal(cleared.policy.switchBelowPercent, 5);
      assert.deepStrictEqual(service.getSettings().providerFallbackByDevice, {});
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("lists devices keyed by proofKeyThumbprint ?? sessionId", () =>
    Effect.gen(function* () {
      const service = yield* setupMockService({
        initialSettings: {
          providerFallbackByDevice: {
            "thumb-phone-1": {
              ...DEFAULT_PROVIDER_FALLBACK_POLICY,
              enabled: true,
              switchBelowPercent: 12,
            },
          },
        },
      });
      yield* runCli(["fallback", "devices", "--base-dir", service.baseDir, "--json"]);
      const out = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly devices: ReadonlyArray<{
          readonly deviceKey: string;
          readonly source: string;
          readonly connected: boolean;
        }>;
      };
      assert.deepStrictEqual(service.sessions.at(-1)?.scopes, [
        AuthOrchestrationReadScope,
        AuthAccessReadScope,
      ]);
      assert.deepStrictEqual(
        out.devices.map((device) => ({
          deviceKey: device.deviceKey,
          source: device.source,
          connected: device.connected,
        })),
        [
          { deviceKey: "thumb-phone-1", source: "override", connected: true },
          { deviceKey: "sess-browser-only", source: "inherited", connected: false },
          { deviceKey: "thumb-tablet-2", source: "inherited", connected: false },
        ],
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("inspects quota and available reset credits without redeeming any credit", () =>
    Effect.gen(function* () {
      const service = yield* setupMockService();
      yield* runCli(["fallback", "quota", "--base-dir", service.baseDir, "--refresh", "--json"]);
      const out = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly cached: boolean;
        readonly accounts: ReadonlyArray<{
          readonly instanceId?: string;
          readonly redeemTarget: Record<string, unknown> | null;
          readonly limits: {
            readonly windows: ReadonlyArray<{ readonly remainingPercent: number }>;
            readonly resetCredits?: {
              readonly availableCount: number;
              readonly nextCreditId?: string;
              readonly options?: ReadonlyArray<{ readonly creditId: string }>;
            };
          };
        }>;
      };
      assert.equal(out.cached, false);
      assert.equal(out.accounts.length, 2);
      assert.equal(out.accounts[0]?.limits.windows[0]?.remainingPercent, 8);
      assert.equal(out.accounts[0]?.limits.resetCredits?.availableCount, 2);
      assert.equal(out.accounts[0]?.limits.resetCredits?.nextCreditId, "credit-weekly-1");
      assert.deepStrictEqual(out.accounts[0]?.redeemTarget, { instanceId: "codex" });
      assert.deepStrictEqual(out.accounts[1]?.redeemTarget, {
        sourceId: "hub-1",
        accountId: "acct-claude",
        creditId: "hub-credit-42",
      });
      const tags = service.requests.filter((r) => r._tag === "Request").map((r) => r.tag);
      assert.deepStrictEqual(tags, [
        WS_METHODS.serverRefreshProviders,
        WS_METHODS.subscribeServerConfig,
      ]);
      assert.notInclude(tags, WS_METHODS.providerConsumeResetCredit);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("gates redeem-credit behind --yes and dispatches native and hub RPC payloads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const emptyDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fallback-no-yes-" });
      const missingYes = yield* Effect.result(
        runCli(["fallback", "redeem-credit", "--base-dir", emptyDir, "--provider", "codex"]),
      );
      assert.equal(missingYes._tag, "Failure");
      if (missingYes._tag === "Failure") assert.include(String(missingYes.failure), "--yes");
      assert.deepStrictEqual(yield* fs.readDirectory(emptyDir), []);

      const service = yield* setupMockService({
        consumeOutcome: { outcome: "reset", warning: "Test fixture warning" },
      });

      yield* runCli([
        "fallback",
        "redeem-credit",
        "--base-dir",
        service.baseDir,
        "--provider",
        "codex",
        "--credit-id",
        "credit-weekly-1",
        "--yes",
        "--json",
      ]);
      const nativeOut = JSON.parse(String((yield* TestConsole.logLines).at(-1))) as {
        readonly outcome: string;
        readonly warning?: string;
      };
      assert.equal(nativeOut.outcome, "reset");
      assert.equal(nativeOut.warning, "Test fixture warning");
      assert.deepStrictEqual(service.sessions.at(-1)?.scopes, [AuthProvidersManageScope]);
      assert.deepStrictEqual(
        service.requests.findLast((r) => r.tag === WS_METHODS.providerConsumeResetCredit)?.payload,
        { instanceId: "codex", creditId: "credit-weekly-1" },
      );

      yield* runCli([
        "fallback",
        "redeem-credit",
        "--base-dir",
        service.baseDir,
        "--source",
        "hub-1",
        "--account",
        "acct-claude",
        "--credit-id",
        "hub-credit-42",
        "--yes",
        "--json",
      ]);
      assert.deepStrictEqual(
        service.requests.findLast((r) => r.tag === WS_METHODS.providerConsumeResetCredit)?.payload,
        { sourceId: "hub-1", accountId: "acct-claude", creditId: "hub-credit-42" },
      );
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );

  it.effect("rejects duplicate targets and stopped server without creating local state", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fallback-stopped-" });

      const dup = yield* Effect.result(
        runCli([
          "fallback",
          "setup",
          "--base-dir",
          baseDir,
          "--target",
          "codex/gpt-5.4",
          "--target",
          "codex/gpt-5.4,reasoningEffort=high",
        ]),
      );
      assert.equal(dup._tag, "Failure");
      if (dup._tag === "Failure") assert.include(String(dup.failure), "unique");

      const stopped = yield* Effect.result(runCli(["fallback", "show", "--base-dir", baseDir]));
      assert.equal(stopped._tag, "Failure");
      if (stopped._tag === "Failure") assert.include(String(stopped.failure), "No running T3 Code");
      assert.deepStrictEqual(yield* fs.readDirectory(baseDir), []);
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
