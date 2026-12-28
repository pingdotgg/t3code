import { AgentToolsList } from "@t3tools/contracts/agentTools";
import {
  McpGatewayServers,
  McpServerIcons,
  ProviderMcpSignInCompleteResult,
} from "@t3tools/contracts/provider";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  HostResourcesSnapshot,
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryInput,
} from "@t3tools/contracts/resourceTelemetry";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerProviderUpdatedPayload,
  ServerSelfUpdateError,
  type ServerConfig,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerSelfUpdateOutcome,
} from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as Story from "../testkit/story/Story.ts";

const { Server } = Story;
type HostRef = ReturnType<typeof Server.host>;

const TRACK_MISMATCH = new ServerSelfUpdateError({
  reason:
    "This Stable build can't update from the Nightly track on its own. Switch the update track back to Stable, or use Review beside Update track to retry the switch to Nightly.",
  trackMismatch: { buildChannel: "latest", savedChannel: "nightly" },
});

const UNCOMMITTED_RESUME = {
  status: "failed",
  stage: "resuming",
  fromVersion: "0.0.30",
  targetVersion: "0.0.31",
  message: "The service launcher resumed without committing the requested server version.",
} as const;

const providersFor = (claudeDigest = "d1") => [
  Server.provider("claudeAgent", "claudeAgent", { catalogDigest: claudeDigest }),
  Server.provider("codex", "codex", { catalogDigest: "c1" }),
  Server.provider("cursor", "cursor", { catalogDigest: "t1" }),
];

const decodeRefreshProvidersInput = Schema.decodeUnknownSync(
  Schema.Struct({
    instanceId: Schema.optional(ProviderInstanceId),
    cwd: Schema.optional(Schema.String),
  }),
);

const refreshProviderSteps = (
  host: HostRef,
  input: { readonly instanceId: string; readonly cwd?: string },
  returnedProvider: ServerConfig["providers"][number],
) =>
  [
    Server.replyRpc(
      host,
      WS_METHODS.serverRefreshProviders,
      ServerProviderUpdatedPayload,
      () => ({ providers: [returnedProvider] }),
      { decodeInput: decodeRefreshProvidersInput },
    ),
    Server.runCommand(host, "refreshProviders", {
      instanceId: ProviderInstanceId.make(input.instanceId),
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
    }),
  ] as const;

const mcpFixture = () => {
  const baseProvider = Server.provider("codex", "codex", {
    checkedAt: "2026-01-01T00:00:00.000Z",
    workspaceSnapshots: [
      {
        cwd: "/repo",
        checkedAt: "2026-01-01T00:00:00.000Z",
        slashCommands: [],
        skills: [],
      },
    ],
  });
  const baseSettings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    defaultAutoPull: false,
    disabledSkills: [],
    projectSettingsOverrides: {},
    secretProviders: {},
    mcpServers: {
      linear: {
        enabled: true,
        transport: { type: "http", url: "https://mcp.linear.app/v1", headers: [] },
      },
    },
  };
  return { baseProvider, baseSettings };
};

const setupMcpSteps = (host: HostRef) =>
  [
    Server.replyRpc(host, WS_METHODS.toolsList, AgentToolsList, () => ({
      mcpServers: [],
      skills: [],
    })),
    Server.replyRpc(host, WS_METHODS.mcpGatewayServers, McpGatewayServers, () => ({
      enabled: true,
      servers: [],
    })),
    Server.replyRpc(host, WS_METHODS.mcpServerIcons, McpServerIcons, () => ({ icons: {} })),
    Server.replyRpc(
      host,
      WS_METHODS.mcpGatewaySignInComplete,
      ProviderMcpSignInCompleteResult,
      () => ({
        signedInAt: "2026-09-01T00:00:00.000Z",
      }),
    ),
    Server.mountAtom(host, "toolsList", undefined, { await: true }),
    Server.mountAtom(host, "mcpServerIcons", undefined, { await: true }),
    Server.mountAtom(host, "mcpGatewayServers", undefined, { await: true }),
  ] as const;

const HISTORY_BASE_ISO = "2026-06-17T12:00:00.000Z";
const HISTORY_BASE_MS = Date.parse(HISTORY_BASE_ISO);
const HISTORY_QUERY_INPUT = { windowMs: 60_000, bucketMs: 10_000 } as const;
const HEALTHY_TELEMETRY_SOURCE = {
  status: "healthy" as const,
  lastSampleAt: Option.none<DateTime.Utc>(),
  lastError: Option.none<string>(),
};
const TELEMETRY_HEALTH = {
  native: HEALTHY_TELEMETRY_SOURCE,
  desktop: HEALTHY_TELEMETRY_SOURCE,
  sidecarVersion: Option.none<string>(),
  sidecarPid: Option.none<number>(),
  restartCount: 0,
  collectionDurationMicros: 100,
  scannedProcessCount: 1,
  retainedProcessCount: 1,
  inaccessibleProcessCount: 0,
};
const HISTORY_RESPONSES = [
  {
    readAtOffsetMs: 63_000,
    retainedSampleCount: 7,
    buckets: [
      [3_000, 10_000, 99],
      [10_000, 20_000, 10],
      [20_000, 30_000, 20],
      [30_000, 40_000, 30],
      [40_000, 50_000, 40],
      [50_000, 60_000, 50],
      [60_000, 63_000, 60],
    ] as const,
  },
  {
    readAtOffsetMs: 68_000,
    retainedSampleCount: 8,
    incremental: true,
    buckets: [
      [8_000, 10_000, 12],
      [60_000, 68_000, 65],
    ] as const,
  },
  {
    readAtOffsetMs: 73_000,
    retainedSampleCount: 8,
    incremental: true,
    buckets: [
      [60_000, 70_000, 66],
      [70_000, 73_000, 70],
    ] as const,
  },
  {
    readAtOffsetMs: 73_000,
    retainedSampleCount: 8,
    buckets: [
      [13_000, 20_000, 15],
      [20_000, 30_000, 20],
      [30_000, 40_000, 30],
      [40_000, 50_000, 40],
      [50_000, 60_000, 50],
      [60_000, 70_000, 66],
      [70_000, 73_000, 70],
    ] as const,
  },
] as const;

const makeHistoryBucket = (startMs: number, endMs: number, avgCpu: number) => ({
  startedAt: DateTime.makeUnsafe(HISTORY_BASE_MS + startMs),
  endedAt: DateTime.makeUnsafe(HISTORY_BASE_MS + endMs),
  avgCpuPercent: avgCpu,
  maxCpuPercent: avgCpu,
  maxRssBytes: 1_024,
  maxProcessCount: 1,
});

const historyBasePayload = (count: number) => {
  const spec = HISTORY_RESPONSES[Math.min(count - 1, HISTORY_RESPONSES.length - 1)]!;
  return {
    spec,
    base: {
      readAt: DateTime.makeUnsafe(HISTORY_BASE_MS + spec.readAtOffsetMs),
      windowMs: 60_000,
      bucketMs: 10_000,
      sampleIntervalMs: 1_000,
      retainedSampleCount: spec.retainedSampleCount,
      topProcesses: [],
      ...("incremental" in spec ? { incremental: spec.incremental } : {}),
    },
    buckets: spec.buckets.map(([s, e, cpu]) => makeHistoryBucket(s, e, cpu)),
  };
};

describe("Spec: Server Self-Update Recovery", () => {
  it.effect("cancels an in-flight boot-service update without entering resume observation", () => {
    const host = Server.updateHost("env-update-boot-cancel", "boot-service");

    return Story.make({ name: "update-boot-cancel", hosts: [host] })(
      Server.connect(host),
      Server.startUpdate(host, "0.0.31", { mode: "loss", loss: "cancel", awaitInstalling: true }),
      Server.cancelUpdate(host),
    );
  });

  it.effect("sends a settings save while a server update is still running", () => {
    const host = Server.updateHost("env-update-settings-save", "boot-service");

    return Story.make({ name: "update-settings-save", hosts: [host] })(
      Server.connect(host),
      Server.startUpdate(host, "0.0.31", { mode: "loss", loss: "cancel", awaitInstalling: true }),
      Server.expectSettingsSaveSent(host),
    );
  });

  it.effect("fails without resuming when a boot-service update closes with no progress", () => {
    const host = Server.updateHost("env-update-boot-no-progress", "boot-service");

    return Story.make({ name: "update-boot-no-progress", hosts: [host] })(
      Server.connect(host),
      Server.startUpdate(host, "0.0.31", { mode: "loss", loss: "no_progress" }),
      Server.expectUpdateFailed(host, { assertNotObserving: true }),
    );
  });

  it.effect("fails without resuming on a boot-service archive verification error", () => {
    const host = Server.updateHost("env-update-boot-error", "boot-service");

    return Story.make({ name: "update-boot-server-error", hosts: [host] })(
      Server.connect(host),
      Server.startUpdate(host, "0.0.31", {
        mode: "loss",
        loss: "server_error",
        awaitInstalling: true,
      }),
      Server.releaseUpdateLoss(host),
      Server.expectUpdateFailed(host, { assertNotObserving: true }),
    );
  });

  it.effect(
    "resumes a boot-service update after stream interrupt and ignores stale ready versions",
    () => {
      const host = Server.updateHost("env-update-boot-interrupt", "boot-service");

      return Story.make({ name: "update-boot-interrupt-resume", hosts: [host] })(
        Server.connect(host),
        Server.startUpdate(host, "0.0.31", {
          mode: "loss",
          loss: "interrupt",
          awaitInstalling: true,
        }),
        Server.releaseUpdateLoss(host),
        Server.awaitUpdateObserving(host),
        Server.expectUpdateState(host, { status: "running", stage: "resuming" }),
        Server.pushUpdateReady(host, "0.0.30"),
        Server.expectUpdateState(host, { status: "running" }),
        Server.pushUpdateReady(host, "0.0.31"),
        Server.expectUpdateSucceeded(host),
      );
    },
  );

  it.effect("resumes a boot-service update across socket drop and reconnect", () => {
    const host = Server.updateHost("env-update-boot-socket", "boot-service");

    return Story.make({ name: "update-boot-socket-resume", hosts: [host] })(
      Server.connect(host),
      Server.startUpdate(host, "0.0.31", { mode: "loss", loss: "socket", awaitInstalling: true }),
      Server.releaseUpdateLoss(host, { reconnect: true }),
      Server.awaitUpdateObserving(host),
      Server.expectUpdateState(host, { status: "running", stage: "resuming" }),
      Server.pushUpdateReady(host, "0.0.30"),
      Server.expectUpdateState(host, { status: "running" }),
      Server.pushUpdateReady(host, "0.0.31"),
      Server.expectUpdateSucceeded(host),
    );
  });

  it.effect("resumes a respawn update across socket drop and reconnect", () => {
    const host = Server.updateHost("env-update-respawn-socket", "respawn");

    return Story.make({ name: "update-respawn-socket-resume", hosts: [host] })(
      Server.connect(host),
      Server.startUpdate(host, "0.0.31", { mode: "loss", loss: "socket", awaitInstalling: true }),
      Server.releaseUpdateLoss(host, { reconnect: true }),
      Server.awaitUpdateObserving(host),
      Server.expectUpdateState(host, { status: "running", stage: "resuming" }),
      Server.pushUpdateReady(host, "0.0.30"),
      Server.expectUpdateState(host, { status: "running" }),
      Server.pushUpdateReady(host, "0.0.31"),
      Server.expectUpdateSucceeded(host),
    );
  });

  it.effect(
    "reports localized track mismatch on desktop-managed streaming updates without resuming",
    () => {
      const host = Server.updateHost("env-update-desktop-stream-mismatch", "desktop-managed");

      return Story.make({ name: "update-desktop-stream-track-mismatch", hosts: [host] })(
        Server.connect(host),
        Server.startUpdate(host, "0.0.31", {
          mode: "loss",
          loss: "track_mismatch",
          trackMismatch: TRACK_MISMATCH,
          awaitInstalling: true,
        }),
        Server.releaseUpdateLoss(host),
        Server.expectUpdateFailed(host, {
          assertNotObserving: true,
          trackMismatchMessage: TRACK_MISMATCH.message,
        }),
      );
    },
  );

  it.effect(
    "reports localized track mismatch on desktop-managed unary updates without resuming",
    () => {
      const host = Server.updateHost("env-update-desktop-unary-mismatch", "desktop-managed", false);

      return Story.make({ name: "update-desktop-unary-track-mismatch", hosts: [host] })(
        Server.connect(host),
        Server.startUpdate(host, "0.0.31", {
          mode: "loss",
          loss: "track_mismatch",
          trackMismatch: TRACK_MISMATCH,
        }),
        Server.expectUpdateFailed(host, {
          assertNotObserving: true,
          trackMismatchMessage: TRACK_MISMATCH.message,
        }),
      );
    },
  );

  it.effect(
    "fails a desktop-managed update on socket drop without entering resume observation",
    () => {
      const host = Server.updateHost("env-update-desktop-socket", "desktop-managed");

      return Story.make({ name: "update-desktop-socket-no-resume", hosts: [host] })(
        Server.connect(host),
        Server.startUpdate(host, "0.0.31", { mode: "loss", loss: "socket", awaitInstalling: true }),
        Server.releaseUpdateLoss(host),
        Server.expectUpdateFailed(host, { assertNotObserving: true, allowInterruptIdle: true }),
      );
    },
  );

  it.effect(
    "fails a launcher update promptly when the replacement server resumes without a matching outcome",
    () => {
      const host = Server.updateHost("env-launcher-uncommitted", "boot-service");

      return Story.make({ name: "launcher-uncommitted-resume", hosts: [host] })(
        Server.connect(host),
        Server.startUpdate(host, "0.0.31", {
          mode: "launcher",
          baselineAt: "2026-08-01T00:00:00.000Z",
        }),
        Server.awaitUpdateObserving(host),
        Server.pushUpdateReady(host, "0.0.30", { at: "2026-08-01T00:00:00.000Z" }),
        Server.expectUpdateState(host, { status: "running", stage: "resuming" }),
        Server.pushUpdateReady(host, "0.0.31", { at: "2026-08-01T00:05:00.000Z" }),
        Server.expectUpdateFailed(host, { exactState: UNCOMMITTED_RESUME }),
      );
    },
  );

  it.effect(
    "waits for a committed launcher outcome after a supervisor reconnect between baseline read and update request",
    () => {
      const host = Server.updateHost("env-launcher-reconnect", "boot-service");
      const committedOutcome: ServerSelfUpdateOutcome = {
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.31",
        status: "committed",
      };

      return Story.make({ name: "launcher-baseline-reconnect", hosts: [host] })(
        Server.connect(host, { interceptLifecycleClose: true }),
        Server.startUpdate(host, "0.0.31", {
          mode: "launcher",
          baselineAt: "2026-08-01T00:00:00.000Z",
          interceptBaseline: true,
        }),
        Server.reconnectDuringBaselineClose(host),
        Server.awaitUpdateObserving(host, { expectedRequestSockets: [1] }),
        // Baseline timestamp was discarded across reconnect, so a different ready.at without
        // an outcome does not abort the wait before the committed outcome arrives.
        Server.pushUpdateReady(host, "0.0.30", { at: "2026-08-01T00:01:00.000Z" }),
        Server.expectUpdateState(host, { status: "running", stage: "resuming" }),
        Server.pushUpdateReady(host, "0.0.31", {
          at: "2026-08-01T00:05:00.000Z",
          updateOutcome: committedOutcome,
        }),
        Server.expectUpdateSucceeded(host),
      );
    },
  );
});

describe("Spec: Server Config Cache and Provider Catalog Digests", () => {
  it.effect(
    "hydrates from cached config immediately and skips saving when live config is unchanged",
    () => {
      const host = Server.host("env-config-clean", {
        label: "Clean Cache Host",
        httpBaseUrl: "https://clean-cache.example.test",
        serverConfig: {
          keybindingsConfigPath: "/cached/keybindings.json",
          providers: providersFor("d1"),
        },
      });

      return Story.make({ name: "config-cache-clean-no-save", hosts: [host] })(
        Server.connect(host, {
          seedCache: {
            keybindingsConfigPath: "/cached/keybindings.json",
            providers: providersFor("d1"),
          },
          holdConfig: true,
          atomOptions: {
            environmentThemes: true,
            usageLimitSources: true,
            providerCatalogDigests: true,
          },
        }),
        Server.expectConfigProjection(host, {
          source: "cache",
          keybindingsConfigPath: "/cached/keybindings.json",
        }),
        Server.expectConfigCache(host, { saves: 0 }),
        Server.releaseConfig(host),
        Server.expectConfigProjection(host, {
          source: "live",
          keybindingsConfigPath: "/cached/keybindings.json",
        }),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 0 }),
      );
    },
  );

  it.effect("hydrates from cached config and persists once when live config differs", () => {
    const host = Server.host("env-config-dirty", {
      label: "Dirty Cache Host",
      httpBaseUrl: "https://dirty-cache.example.test",
      serverConfig: { keybindingsConfigPath: "/live/keybindings.json" },
    });

    return Story.make({ name: "config-cache-dirty-persists-once", hosts: [host] })(
      Server.connect(host, {
        seedCache: { keybindingsConfigPath: "/cached/keybindings.json" },
        holdConfig: true,
        atomOptions: {
          environmentThemes: true,
          usageLimitSources: true,
          providerCatalogDigests: true,
        },
      }),
      Server.expectConfigProjection(host, {
        source: "cache",
        keybindingsConfigPath: "/cached/keybindings.json",
      }),
      Server.expectConfigCache(host, { saves: 0 }),
      Server.releaseConfig(host),
      Server.expectConfigProjection(host, {
        source: "live",
        keybindingsConfigPath: "/live/keybindings.json",
      }),
      Story.advance("10 seconds"),
      Server.expectConfigCache(host, {
        saves: 1,
        keybindingsConfigPath: "/live/keybindings.json",
      }),
    );
  });

  it.effect(
    "hydrates enabled cached usageLimitSources with original checkedAt, persists only enabled ones, and clears on empty live update",
    () => {
      const enabledId = UsageLimitSourceId.make("hub-enabled");
      const disabledId = UsageLimitSourceId.make("hub-disabled");
      const settingsWithSources: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        usageLimitSources: {
          [enabledId]: {
            kind: "cliproxy",
            url: "https://enabled.example.test",
            managementKey: "",
            enabled: true,
          },
          [disabledId]: {
            kind: "cliproxy",
            url: "https://disabled.example.test",
            managementKey: "",
            enabled: false,
          },
        },
      };
      const cachedEnabled = {
        id: enabledId,
        kind: "cliproxy" as const,
        label: "Enabled Hub",
        checkedAt: "2026-04-10T00:00:00.000Z",
        accounts: [],
      };
      const cachedDisabled = {
        id: disabledId,
        kind: "cliproxy" as const,
        label: "Disabled Hub",
        checkedAt: "2026-04-10T00:00:00.000Z",
        accounts: [],
      };
      const liveEnabled = {
        ...cachedEnabled,
        checkedAt: "2026-04-10T00:05:00.000Z",
        label: "Enabled Hub Updated",
      };
      const host = Server.host("env-usage-sources-cache", {
        label: "Usage Sources Cache Host",
        httpBaseUrl: "https://usage-sources-cache.example.test",
        serverConfig: { settings: settingsWithSources },
      });

      return Story.make({ name: "usage-limit-sources-cache-hydration", hosts: [host] })(
        Server.connect(host, {
          seedCache: {
            settings: settingsWithSources,
            usageLimitSources: [cachedEnabled, cachedDisabled],
          },
          holdConfig: true,
          atomOptions: { usageLimitSources: true },
        }),
        Server.expectConfigProjection(host, { source: "cache" }),
        Server.expectConfig(
          host,
          "hydrates only enabled cached source with original checkedAt",
          (cfg) => {
            expect(cfg.usageLimitSources).toEqual([cachedEnabled]);
          },
        ),
        Server.releaseConfig(host),
        Server.expectConfigProjection(host, { source: "live" }),
        Story.Host.pushConfig(host, {
          version: 1,
          type: "usageLimitSourcesUpdated",
          payload: { sources: [liveEnabled, cachedDisabled] },
        }),
        Server.expectConfig(
          host,
          "live usageLimitSourcesUpdated replaces cached sources",
          (cfg) => {
            expect(cfg.usageLimitSources).toEqual([liveEnabled, cachedDisabled]);
          },
          { awaitPredicate: (cfg) => cfg.usageLimitSources?.[0]?.label === "Enabled Hub Updated" },
        ),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, {
          check: (cached) => {
            expect(cached?.usageLimitSources).toEqual([liveEnabled]);
          },
        }),
        Story.Host.pushConfig(host, {
          version: 1,
          type: "usageLimitSourcesUpdated",
          payload: { sources: [] },
        }),
        Server.expectConfig(
          host,
          "empty live usageLimitSourcesUpdated clears sources authoritatively",
          (cfg) => {
            expect(cfg.usageLimitSources).toBeUndefined();
          },
          { awaitPredicate: (cfg) => cfg.usageLimitSources === undefined },
        ),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, {
          check: (cached) => {
            expect(cached?.usageLimitSources).toBeUndefined();
          },
        }),
      );
    },
  );

  it.effect(
    "caches provider machine catalogs by digest across reconnects and buffers newer digests until config advances",
    () => {
      const slashCommands = [{ name: "compact" }];
      const newerCommands = [{ name: "new" }];
      const host = Server.host("env-provider-digests", {
        label: "Catalog Digest Host",
        httpBaseUrl: "https://provider-digests.example.test",
        serverConfig: {
          keybindingsConfigPath: "/cached/keybindings.json",
          providers: providersFor("d1"),
        },
      });

      return Story.make({ name: "provider-catalog-digest-caching", hosts: [host] })(
        Server.connect(host, {
          atomOptions: {
            environmentThemes: true,
            usageLimitSources: true,
            providerCatalogDigests: true,
          },
        }),
        ...refreshProviderSteps(
          host,
          { instanceId: "claudeAgent", cwd: "/repo" },
          Server.provider("claudeAgent", "claudeAgent", { catalogDigest: "d1", slashCommands }),
        ),
        Server.expectConfig(
          host,
          "claudeAgent catalog d1 loaded",
          (cfg) => {
            expect(cfg.providers[0]?.slashCommands).toEqual(slashCommands);
          },
          { awaitPredicate: (cfg) => cfg.providers[0]?.loadedCatalogDigest === "d1" },
        ),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, {
          check: (cached) => {
            expect(cached?.providers[0]).toMatchObject({
              slashCommands,
              loadedCatalogDigest: "d1",
            });
          },
        }),

        // Cached digest survives reconnect.
        Story.Client.reconnect(host),
        Server.pushConfigSnapshot(host, (current) => ({
          ...current,
          keybindingsConfigPath: "/reconnected/keybindings.json",
          providers: providersFor("d1"),
        })),
        Server.expectConfig(
          host,
          "reconnected snapshot retains cached catalog d1",
          (cfg) => {
            expect(cfg.providers[0]).toMatchObject({
              slashCommands,
              loadedCatalogDigest: "d1",
            });
          },
          {
            awaitPredicate: (cfg) => cfg.keybindingsConfigPath === "/reconnected/keybindings.json",
          },
        ),

        // Stale digest (d0) is ignored; newer digest (d2) is buffered until config advances.
        ...refreshProviderSteps(
          host,
          { instanceId: "claudeAgent", cwd: "/repo" },
          Server.provider("claudeAgent", "claudeAgent", {
            catalogDigest: "d0",
            slashCommands: [{ name: "old" }],
          }),
        ),
        ...refreshProviderSteps(
          host,
          { instanceId: "codex", cwd: "/repo" },
          Server.provider("codex", "codex", { catalogDigest: "c1" }),
        ),
        Server.expectConfig(
          host,
          "stale digest d0 ignored",
          (cfg) => {
            expect(cfg.providers[0]).toMatchObject({
              slashCommands,
              loadedCatalogDigest: "d1",
            });
          },
          { awaitPredicate: (cfg) => cfg.providers[1]?.loadedCatalogDigest === "c1" },
        ),

        ...refreshProviderSteps(
          host,
          { instanceId: "claudeAgent", cwd: "/repo" },
          Server.provider("claudeAgent", "claudeAgent", {
            catalogDigest: "d2",
            slashCommands: newerCommands,
          }),
        ),
        ...refreshProviderSteps(
          host,
          { instanceId: "cursor", cwd: "/repo" },
          Server.provider("cursor", "cursor", { catalogDigest: "t1" }),
        ),
        Server.expectConfig(
          host,
          "newer digest d2 held until server config advances",
          (cfg) => {
            expect(cfg.providers[0]).toMatchObject({ loadedCatalogDigest: "d1" });
          },
          { awaitPredicate: (cfg) => cfg.providers[2]?.loadedCatalogDigest === "t1" },
        ),

        Server.pushConfigSnapshot(host, (current) => ({
          ...current,
          providers: providersFor("d2"),
        })),
        Server.expectConfig(
          host,
          "buffered digest d2 applied once config advances",
          (cfg) => {
            expect(cfg.providers[0]).toMatchObject({
              slashCommands: newerCommands,
              loadedCatalogDigest: "d2",
            });
          },
          { awaitPredicate: (cfg) => cfg.providers[0]?.loadedCatalogDigest === "d2" },
        ),
      );
    },
  );

  it.effect("keeps a folder scan's personal skill names for sent messages across a restart", () => {
    const host = Server.host("env-skill-mentions", {
      serverConfig: { providers: [Server.provider("claudeAgent", "claudeAgent")] },
    });
    const skill = (name: string, scope: string, root = `/${scope}`) => ({
      name,
      path: `${root}/${name}/SKILL.md`,
      scope,
      enabled: true,
    });
    const retained = [{ instanceId: "claudeAgent", skills: ["land"] }];
    const scan = (
      instanceId: string,
      cwd: string,
      checkedAt: string,
      skills: ReadonlyArray<ReturnType<typeof skill>>,
      fallbackCwd?: string,
    ) =>
      refreshProviderSteps(
        host,
        { instanceId, cwd },
        Server.provider(instanceId, instanceId, {
          workspaceSnapshots: [
            {
              cwd,
              ...(fallbackCwd === undefined ? {} : { fallbackCwd }),
              checkedAt,
              slashCommands: [],
              skills,
            },
          ],
        }),
      );

    return Story.make({ name: "provider-skill-mentions", hosts: [host] })(
      Server.connect(host),
      ...scan(
        "claudeAgent",
        "/repo",
        "2026-04-10T00:02:00.000Z",
        [
          skill("land", "user"),
          skill("deploy", "project"),
          // A relative config directory: user scope, but the folder's own files.
          skill("lint", "user", "/repo/.claude/skills"),
          skill("ship", "user", "/main/.claude/skills"),
        ],
        "/main",
      ),
      Server.expectSkillMentions(host, retained),
      // No folder has a scan after a restart, and Claude lists no skills outside one.
      Server.restart(host),
      Server.expectSkillMentions(host, retained),
      // The server answers another folder from a scan it ran before `old` was renamed to `land`.
      ...scan("claudeAgent", "/other", "2026-04-10T00:01:00.000Z", [skill("old", "user")]),
      ...scan("codex", "/repo", "2026-04-10T00:03:00.000Z", [skill("review", "user")]),
      Server.expectSkillMentions(host, [...retained, { instanceId: "codex", skills: ["review"] }]),
    );
  });
});

describe("Spec: Server Lifecycle Stream and Host Resources", () => {
  it.effect(
    "shares one subscribeServerLifecycle stream across atoms and resets welcome on reconnect",
    () => {
      const host = Server.host("env-lifecycle-stream", {
        label: "Lifecycle Host",
        httpBaseUrl: "https://lifecycle.example.test",
      });
      const outcome: ServerSelfUpdateOutcome = {
        id: "update-1",
        fromVersion: "0.0.30",
        targetVersion: "0.0.31",
        status: "rolled-back",
        reason: "prepared-timeout",
      };
      const migration: ServerLifecycleLegacyThreadMigrationPayload = {
        status: "running",
        totalThreadCount: 4,
      };

      return Story.make({ name: "lifecycle-stream-sharing-and-reconnect", hosts: [host] })(
        Server.connect(host, { mountLiveConfig: false }),
        Server.mountLifecycle(host),
        Server.awaitLifecycleSub(host, 1),

        Server.pushLifecycleEvent(host, 1, (environment) => ({
          version: 1,
          sequence: 1,
          type: "welcome",
          payload: { environment, cwd: "/first", projectName: "first" },
        })),
        Server.expectAtom(host, "welcome", {
          predicate: (v) => v.cwd === "/first",
          check: (v, environment) => {
            expect(v).toEqual({ environment, cwd: "/first", projectName: "first" });
          },
        }),

        Server.pushLifecycleEvent(host, 1, (environment) => ({
          version: 1,
          sequence: 2,
          type: "ready",
          payload: { at: "2026-08-01T00:00:00.000Z", environment, updateOutcome: outcome },
        })),
        Server.pushLifecycleEvent(host, 1, () => ({
          version: 1,
          sequence: 3,
          type: "legacyThreadMigration",
          payload: migration,
        })),
        Server.expectAtom(host, "updateOutcome", {
          predicate: (v) => v.id === outcome.id,
          check: (v) => expect(v).toEqual(outcome),
        }),
        Server.expectAtom(host, "legacyThreadMigration", {
          predicate: (v) => v.totalThreadCount === migration.totalThreadCount,
          check: (v) => expect(v).toEqual(migration),
        }),
        Server.expectLifecycleQuiet(host, { subscribeCalls: 1 }),

        // Reconnect resets welcome to Initial, opens sub #2, and ignores stale sub #1 events.
        Server.reconnect(host, { awaitWelcomeReset: true }),
        Server.awaitLifecycleSub(host, 2),
        Server.pushLifecycleEvent(host, 1, (environment) => ({
          version: 1,
          sequence: 4,
          type: "welcome",
          payload: { environment, cwd: "/stale", projectName: "first" },
        })),
        Server.pushLifecycleEvent(host, 2, (environment) => ({
          version: 1,
          sequence: 1,
          type: "welcome",
          payload: { environment, cwd: "/second", projectName: "second" },
        })),
        Server.expectAtom(host, "welcome", {
          predicate: (v) => v.cwd === "/second",
          check: (v, environment) => {
            expect(v).toEqual({ environment, cwd: "/second", projectName: "second" });
          },
        }),
      );
    },
  );

  it.effect("polls liveHostResources every 15 seconds while mounted and stops on unmount", () => {
    const host = Server.host("env-host-resources", {
      label: "Host Resources Host",
      httpBaseUrl: "https://host-resources.example.test",
    });

    return Story.make({ name: "host-resources-15s-polling", hosts: [host] })(
      Server.connect(host, { mountLiveConfig: false }),
      Server.useFakePollingTimers(),
      Server.replyRpc(
        host,
        WS_METHODS.serverGetHostResources,
        HostResourcesSnapshot,
        ({ count }) => ({
          sampledAt: count - 1,
          cpuUtilization: 0.25,
          cpuCount: 8,
          availableMemoryBytes: 8_000,
          totalMemoryBytes: 16_000,
        }),
      ),
      Server.mountAtom(host, "liveHostResources"),
      Server.expectAtom(host, "liveHostResources", { predicate: (v) => v.sampledAt === 0 }),
      Server.expectRpc(host, { [WS_METHODS.serverGetHostResources]: 1 }),
      Server.advancePollingTimers(5_000),
      Server.expectRpc(host, { [WS_METHODS.serverGetHostResources]: 1 }),
      Server.advancePollingTimers(9_999),
      Server.expectRpc(host, { [WS_METHODS.serverGetHostResources]: 1 }),
      Server.advancePollingTimers(1),
      Server.expectAtom(host, "liveHostResources", { predicate: (v) => v.sampledAt === 1 }),
      Server.expectRpc(host, { [WS_METHODS.serverGetHostResources]: 2 }),
      Server.unmountAtom(host, "liveHostResources"),
      Server.advancePollingTimers(30_000),
      Server.expectRpc(host, { [WS_METHODS.serverGetHostResources]: 2 }),
    );
  });
});

describe("Spec: Server MCP and Tools Selective Invalidation", () => {
  it.effect(
    "selectively invalidates toolsList, mcpGatewayServers, and mcpServerIcons on targeted config changes and revision bumps",
    () => {
      const { baseProvider, baseSettings } = mcpFixture();
      const host = Server.host("env-mcp-invalidation", {
        label: "MCP & Tools Host",
        httpBaseUrl: "https://mcp.example.test",
        serverConfig: { providers: [baseProvider], settings: baseSettings },
      });
      const skillToggled: ServerSettings = {
        ...baseSettings,
        defaultAutoPull: true,
        disabledSkills: ["skill-a"],
      };
      const v2Settings: ServerSettings = {
        ...skillToggled,
        mcpServers: {
          linear: {
            enabled: true,
            transport: { type: "http", url: "https://mcp.linear.app/v2", headers: [] },
          },
        },
      };

      return Story.make({ name: "mcp-and-tools-selective-invalidation", hosts: [host] })(
        Server.connect(host, {
          atomOptions: { usageLimitSources: true },
          microtaskScheduler: true,
        }),
        ...setupMcpSteps(host),
        Server.expectRpc(host, {
          [WS_METHODS.toolsList]: 1,
          [WS_METHODS.mcpGatewayServers]: 1,
          [WS_METHODS.mcpServerIcons]: 1,
        }),

        // Unrelated config churn leaves all three queries untouched.
        Server.pushConfigSnapshot(host, (current) => ({
          ...current,
          usageLimitSources: [
            {
              id: UsageLimitSourceId.make("usage-1"),
              kind: "http",
              label: "Usage 1",
              checkedAt: "2026-01-01T00:01:00.000Z",
              accounts: [],
            },
          ],
          providers: [
            {
              ...baseProvider,
              checkedAt: "2026-01-01T00:01:00.000Z",
              workspaceSnapshots: [
                {
                  cwd: "/repo",
                  checkedAt: "2026-01-01T00:01:00.000Z",
                  slashCommands: [{ name: "compact" }],
                  skills: [],
                },
              ],
            },
          ],
          settings: { ...baseSettings, defaultAutoPull: true },
        })),
        Server.expectConfig(host, "unrelated config applied", () => {}, {
          awaitPredicate: (cfg) => cfg.settings.defaultAutoPull === true,
        }),
        Story.settle(1),
        Server.expectRpc(host, {
          [WS_METHODS.toolsList]: 1,
          [WS_METHODS.mcpGatewayServers]: 1,
          [WS_METHODS.mcpServerIcons]: 1,
        }),

        // Skill toggle refetches only toolsList.
        Server.pushSettings(host, skillToggled),
        Server.expectAtom(host, "toolsList"),
        Server.expectRpc(host, {
          [WS_METHODS.toolsList]: 2,
          [WS_METHODS.mcpGatewayServers]: 1,
          [WS_METHODS.mcpServerIcons]: 1,
        }),

        // Changing an MCP HTTP URL refreshes gateway servers, server icons, and toolsList.
        Server.pushSettings(host, v2Settings),
        Server.expectAtom(host, "mcpGatewayServers"),
        Server.expectAtom(host, "mcpServerIcons"),
        Server.expectAtom(host, "toolsList"),
        Server.expectRpc(host, {
          [WS_METHODS.toolsList]: 3,
          [WS_METHODS.mcpGatewayServers]: 2,
          [WS_METHODS.mcpServerIcons]: 2,
        }),

        // Sign-in completion and manual revision bump refresh gateway + icons, leaving tools untouched.
        Server.runCommand(host, "mcpGatewaySignInComplete", {
          server: "linear",
          callbackUrl: "http://127.0.0.1:4321/callback?code=ok",
        }),
        Server.expectAtom(host, "mcpGatewayServers"),
        Server.expectAtom(host, "mcpServerIcons"),
        Server.expectRpc(host, {
          [WS_METHODS.toolsList]: 3,
          [WS_METHODS.mcpGatewayServers]: 3,
          [WS_METHODS.mcpServerIcons]: 3,
        }),

        Server.bumpMcpGatewayRevision(host),
        Server.expectAtom(host, "mcpGatewayServers"),
        Server.expectAtom(host, "mcpServerIcons"),
        Server.expectRpc(host, {
          [WS_METHODS.toolsList]: 3,
          [WS_METHODS.mcpGatewayServers]: 4,
          [WS_METHODS.mcpServerIcons]: 4,
        }),
      );
    },
  );

  it.effect(
    "skips refetching mcpGatewayServers on fresh remount and refetches once if settings changed while unmounted",
    () => {
      const { baseProvider, baseSettings } = mcpFixture();
      const host = Server.host("env-mcp-remount", {
        label: "MCP Remount Host",
        httpBaseUrl: "https://mcp-remount.example.test",
        serverConfig: { providers: [baseProvider], settings: baseSettings },
      });

      return Story.make({ name: "mcp-gateway-remount-freshness", hosts: [host] })(
        Server.connect(host, {
          atomOptions: { usageLimitSources: true },
          microtaskScheduler: true,
        }),
        ...setupMcpSteps(host),
        Server.expectRpc(host, { [WS_METHODS.mcpGatewayServers]: 1 }),

        // Remounting while fresh after trigger disposal does not refetch.
        Server.unmountAtom(host, "mcpGatewayServers"),
        Server.mountAtom(host, "mcpGatewayServers", undefined, { await: true }),
        Server.expectRpc(host, { [WS_METHODS.mcpGatewayServers]: 1 }),

        // Settings changing while unmounted stay quiet until remount, then refetch once.
        Server.unmountAtom(host, "mcpGatewayServers"),
        Server.pushSettings(host, { ...baseSettings, mcpServers: {} }),
        Story.settle(1),
        Server.expectRpc(host, { [WS_METHODS.mcpGatewayServers]: 1 }),

        Server.mountAtom(host, "mcpGatewayServers", undefined, { await: true }),
        Server.expectRpc(host, { [WS_METHODS.mcpGatewayServers]: 2 }),
      );
    },
  );
});

describe("Spec: Server Resource Telemetry Histories", () => {
  for (const kind of ["resourceTelemetryHistory", "processResourceHistory"] as const) {
    it.effect(
      `merges incremental leading/trailing buckets and falls back to full reads for ${kind}`,
      () => {
        const host = Server.host(`env-${kind}`, {
          label: `Telemetry Host (${kind})`,
          httpBaseUrl: `https://${kind.toLowerCase()}.example.test`,
        });
        const isTelemetry = kind === "resourceTelemetryHistory";
        const method = isTelemetry
          ? WS_METHODS.serverGetResourceTelemetryHistory
          : WS_METHODS.serverGetProcessResourceHistory;

        const stubRpc = isTelemetry
          ? Server.replyRpc(
              host,
              method,
              ResourceTelemetryHistory,
              ({ count }) => {
                const { base, buckets } = historyBasePayload(count);
                return {
                  ...base,
                  buckets: buckets.map((b) => ({ ...b, ioReadBytes: 0, ioWriteBytes: 0 })),
                  health: TELEMETRY_HEALTH,
                };
              },
              { decodeInput: Schema.decodeUnknownSync(ResourceTelemetryHistoryInput) },
            )
          : Server.replyRpc(
              host,
              method,
              ServerProcessResourceHistoryResult,
              ({ count }) => {
                const { base, buckets } = historyBasePayload(count);
                return { ...base, totalCpuSecondsApprox: 1, buckets, error: Option.none() };
              },
              { decodeInput: Schema.decodeUnknownSync(ServerProcessResourceHistoryInput) },
            );

        return Story.make({ name: `incremental-${kind}`, hosts: [host] })(
          Server.connect(host, { mountLiveConfig: false }),
          Server.useFakePollingTimers(),
          stubRpc,
          Server.mountAtom(host, kind, HISTORY_QUERY_INPUT),
          Server.expectAtom(host, kind, {
            check: (value) => {
              expect(value.buckets.map((b) => b.avgCpuPercent)).toEqual([
                99, 10, 20, 30, 40, 50, 60,
              ]);
            },
          }),
          Server.expectRpc(host, { method, requests: [HISTORY_QUERY_INPUT] }),
          Server.advancePollingTimers(5_000),
          Server.expectAtom(host, kind, {
            predicate: (v) => v.buckets[0]?.avgCpuPercent === 12,
            check: (value) => {
              expect(value.incremental).toBe(false);
              expect(value.buckets.map((b) => b.avgCpuPercent)).toEqual([
                12, 10, 20, 30, 40, 50, 65,
              ]);
              expect(DateTime.toEpochMillis(value.buckets[0]!.startedAt)).toBe(
                HISTORY_BASE_MS + 8_000,
              );
            },
          }),
          Server.expectRpc(host, {
            method,
            requests: [
              HISTORY_QUERY_INPUT,
              { ...HISTORY_QUERY_INPUT, sinceTimestamp: HISTORY_BASE_MS + 60_000 },
            ],
          }),
          Server.advancePollingTimers(5_000),
          Server.expectAtom(host, kind, {
            predicate: (v) => v.buckets[0]?.avgCpuPercent === 15,
            check: (value) => {
              expect(value.buckets.map((b) => b.avgCpuPercent)).toEqual([
                15, 20, 30, 40, 50, 66, 70,
              ]);
              expect(DateTime.toEpochMillis(value.buckets[0]!.startedAt)).toBe(
                HISTORY_BASE_MS + 13_000,
              );
            },
          }),
          Server.expectRpc(host, {
            method,
            requests: [
              HISTORY_QUERY_INPUT,
              { ...HISTORY_QUERY_INPUT, sinceTimestamp: HISTORY_BASE_MS + 60_000 },
              { ...HISTORY_QUERY_INPUT, sinceTimestamp: HISTORY_BASE_MS + 60_000 },
              HISTORY_QUERY_INPUT,
            ],
          }),
        );
      },
    );
  }
});
