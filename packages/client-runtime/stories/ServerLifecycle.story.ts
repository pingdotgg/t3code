import {
  AgentToolsList,
  BotRouterOverviewSnapshot,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentThemeId,
  HostResourcesSnapshot,
  McpGatewayServers,
  McpServerIcons,
  ProjectId,
  ProviderInstanceId,
  ProviderMcpSignInCompleteResult,
  ResourceTelemetryHistory,
  ResourceTelemetryHistoryInput,
  ServerProcessResourceHistoryInput,
  ServerProcessResourceHistoryResult,
  ServerProviderUpdatedPayload,
  ServerSelfUpdateError,
  UsageLimitSourceId,
  WS_METHODS,
  type ServerConfig,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerSelfUpdateOutcome,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
    mcpGatewayEnabled: false,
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

  it.effect(
    "resumes an SSH server update across restart and fails without observing on SSH download error",
    () => {
      const okHost = Server.updateHost("env-update-ssh-ok", null);
      const failHost = Server.updateHost("env-update-ssh-fail", null);

      return Story.make({ name: "update-ssh-recovery-and-failure", hosts: [okHost, failHost] })(
        Server.connect(okHost, {
          atomOptions: {
            updateSshServer: () =>
              Effect.succeed({ targetVersion: "0.0.31", method: "respawn" as const }),
          },
        }),
        Server.startUpdate(okHost, "0.0.31", { mode: "ssh" }),
        Server.awaitUpdateObserving(okHost),
        Server.expectUpdateState(okHost, { status: "running", stage: "resuming" }),
        Server.pushUpdateReady(okHost, "0.0.30"),
        Server.expectUpdateState(okHost, { status: "running" }),
        Server.pushUpdateReady(okHost, "0.0.31"),
        Server.expectUpdateSucceeded(okHost),

        Server.connect(failHost, {
          atomOptions: {
            updateSshServer: () =>
              Effect.fail(new ServerSelfUpdateError({ reason: "SSH download failed" })),
          },
        }),
        Server.startUpdate(failHost, "0.0.31", { mode: "ssh" }),
        Server.expectUpdateFailed(failHost, { assertNotObserving: true }),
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

  it.effect(
    "invalidates branch lists when remoteBranchDisplayDays or hideMergedRemoteBranches changes globally or per project",
    () => {
      const host = Server.host("env-branch-filter-invalidation", {
        label: "Branch Filter Host",
        httpBaseUrl: "https://branch-filter.example.test",
      });
      const projectId = ProjectId.make("remote-days");
      const withDisplayDays: ServerSettings = {
        ...DEFAULT_SERVER_SETTINGS,
        remoteBranchDisplayDays: 7,
      };
      const withProjectOverride: ServerSettings = {
        ...withDisplayDays,
        projectSettingsOverrides: { [projectId]: { remoteBranchDisplayDays: 0 } },
      };
      const withUnrelatedChange: ServerSettings = {
        ...withProjectOverride,
        branchNamePrefix: "feature",
      };
      const withOverrideCleared: ServerSettings = {
        ...withUnrelatedChange,
        projectSettingsOverrides: {},
      };
      const withMergedVisibility: ServerSettings = {
        ...withOverrideCleared,
        hideMergedRemoteBranches: false,
      };

      return Story.make({ name: "branch-list-settings-invalidation", hosts: [host] })(
        Server.connect(host),
        Server.pushSettings(host, withDisplayDays),
        Server.expectVcsRefsCacheState(host, { revision: 1, persistedCacheReadable: false }),
        Server.pushSettings(host, withProjectOverride),
        Server.expectVcsRefsCacheState(host, { revision: 2 }),
        Server.pushSettings(host, withUnrelatedChange),
        Server.expectVcsRefsCacheState(host, { revision: 2 }),
        Server.pushSettings(host, withOverrideCleared),
        Server.expectVcsRefsCacheState(host, { revision: 3 }),
        Server.pushSettings(host, withMergedVisibility),
        Server.expectVcsRefsCacheState(host, { revision: 4 }),
      );
    },
  );

  it.effect(
    "deduplicates durable config cache saves across unchanged keybindings, reordered observability, check stamps, and transient updates",
    () => {
      const host = Server.host("env-config-dedup", {
        label: "Config Dedup Host",
        httpBaseUrl: "https://config-dedup.example.test",
        serverConfig: {
          providers: [
            Server.provider("codex", "codex", {
              checkedAt: "2026-11-28T00:00:00.000Z",
              usageLimits: { checkedAt: "2026-11-28T00:00:00.000Z", windows: [] },
            }),
          ],
        },
      });
      const keybindingsEvent = (key: string) =>
        ({
          version: 1,
          type: "keybindingsUpdated",
          payload: {
            keybindings: [
              {
                command: "terminal.toggle",
                shortcut: {
                  key,
                  metaKey: false,
                  ctrlKey: false,
                  shiftKey: false,
                  altKey: false,
                  modKey: true,
                },
              },
            ],
            issues: [],
          },
        }) as const;
      const observability = {
        logsDirectoryPath: "/synthetic/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      };
      const reorderedObservability = Object.fromEntries(
        Object.entries(observability).toReversed(),
      ) as typeof observability;

      return Story.make({ name: "config-cache-dedup-and-throttle", hosts: [host] })(
        Server.connect(host, {
          atomOptions: { environmentThemes: true, usageLimitSources: true },
        }),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 1 }),

        // Transient themes, usage limit sources, and stall updates do not trigger cache writes.
        Server.pushConfigEvent(host, {
          version: 1,
          type: "environmentThemesUpdated",
          payload: {
            themes: [
              {
                id: EnvironmentThemeId.make("theme-test"),
                name: "Test theme",
                appearance: "dark",
                canvas: "#111111",
                accent: "#ffffff",
              },
            ],
          },
        }),
        Server.pushConfigEvent(host, {
          version: 1,
          type: "usageLimitSourcesUpdated",
          payload: {
            sources: [
              {
                id: UsageLimitSourceId.make("source-test"),
                kind: "cliproxy",
                label: "Test source",
                checkedAt: "2026-10-20T07:50:37.633Z",
                accounts: [],
              },
            ],
          },
        }),
        Server.pushConfigSnapshot(host, (current) => ({
          ...current,
          lastEventLoopStall: {
            detectedAt: "2026-10-20T07:50:37.633Z",
            durationMs: 1000,
            loadAverage: 1,
            cpuCount: 8,
          },
        })),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 1 }),

        // Duplicate keybindings skip save; changed keybindings save once.
        Server.pushConfigEvent(host, keybindingsEvent("p")),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 2 }),
        Server.pushConfigEvent(host, keybindingsEvent("p")),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 2 }),
        Server.pushConfigEvent(host, keybindingsEvent("q")),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 3 }),

        // Reordered nested observability keys skip save; changed field saves once.
        Server.pushConfigSnapshot(host, (current) => ({ ...current, observability })),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 4 }),
        Server.pushConfigSnapshot(host, (current) => ({
          ...current,
          observability: reorderedObservability,
        })),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 4 }),
        Server.pushConfigSnapshot(host, (current) => ({
          ...current,
          observability: { ...observability, otlpTracesUrl: "https://traces.example.test" },
        })),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 5 }),

        // Provider check stamps save at most every 5 minutes unless another field (enabled) changes.
        Server.pushConfigSnapshot(host, (current) => ({
          ...current,
          providers: [
            Server.provider("codex", "codex", {
              checkedAt: "2026-11-28T00:00:10.000Z",
              usageLimits: { checkedAt: "2026-11-28T00:00:10.000Z", windows: [] },
            }),
          ],
        })),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 5 }),
        Server.pushConfigSnapshot(host, (current) => ({
          ...current,
          providers: [
            Server.provider("codex", "codex", {
              enabled: false,
              checkedAt: "2026-11-28T00:00:20.000Z",
              usageLimits: { checkedAt: "2026-11-28T00:00:20.000Z", windows: [] },
            }),
          ],
        })),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, { saves: 6 }),
        Story.advance("5 minutes"),
        Server.pushConfigSnapshot(host, (current) => ({
          ...current,
          providers: [
            Server.provider("codex", "codex", {
              enabled: false,
              checkedAt: "2026-11-28T00:05:40.000Z",
              usageLimits: { checkedAt: "2026-11-28T00:05:40.000Z", windows: [] },
            }),
          ],
        })),
        Story.advance("10 seconds"),
        Server.expectConfigCache(host, {
          saves: 7,
          check: (cached) => {
            expect(cached?.providers[0]?.checkedAt).toBe("2026-11-28T00:05:40.000Z");
          },
        }),
      );
    },
  );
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

  it.effect(
    "refreshes botRouterOverview immediately on botRouterSubscribeRefreshes push without waiting for polling",
    () => {
      const host = Server.host("env-bot-router-overview", {
        label: "Bot Router Host",
        httpBaseUrl: "https://bot-router.example.test",
      });

      return Story.make({ name: "bot-router-overview-live-refresh", hosts: [host] })(
        Server.connect(host, { mountLiveConfig: false }),
        Server.recordBotRefreshes(host),
        Server.replyRpc(
          host,
          WS_METHODS.botRouterGetOverview,
          BotRouterOverviewSnapshot,
          ({ count }) => ({
            enabled: true,
            botThreadId: null,
            routerContextTokens: null,
            routerContextWindowTokens: null,
            totalBypassedEventCount: count,
            totalEscalatedEventCount: 0,
            inboxItems: [],
            lanes: [],
            updatedAt: "2026-01-01T00:00:00.000Z",
          }),
        ),
        Server.mountAtom(host, "botRouterOverview", undefined, { await: true }),
        Server.expectAtom(host, "botRouterOverview", {
          predicate: (v) => v.totalBypassedEventCount === 1,
        }),
        Server.expectRpc(host, { [WS_METHODS.botRouterGetOverview]: 1 }),
        Server.pushBotRefresh(host, 1),
        Server.expectAtom(host, "botRouterOverview", {
          predicate: (v) => v.totalBypassedEventCount === 2,
        }),
        Server.expectRpc(host, { [WS_METHODS.botRouterGetOverview]: 2 }),
        Server.unmountAtom(host, "botRouterOverview"),
      );
    },
  );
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
      const gatewayEnabled: ServerSettings = { ...skillToggled, mcpGatewayEnabled: true };
      const v2Settings: ServerSettings = {
        ...gatewayEnabled,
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

        // Toggling mcpGatewayEnabled refetches only mcpGatewayServers.
        Server.pushSettings(host, gatewayEnabled),
        Server.expectAtom(host, "mcpGatewayServers"),
        Server.expectRpc(host, {
          [WS_METHODS.toolsList]: 2,
          [WS_METHODS.mcpGatewayServers]: 2,
          [WS_METHODS.mcpServerIcons]: 1,
        }),

        // Changing an MCP HTTP URL refreshes gateway servers, server icons, and toolsList.
        Server.pushSettings(host, v2Settings),
        Server.expectAtom(host, "mcpGatewayServers"),
        Server.expectAtom(host, "mcpServerIcons"),
        Server.expectAtom(host, "toolsList"),
        Server.expectRpc(host, {
          [WS_METHODS.toolsList]: 3,
          [WS_METHODS.mcpGatewayServers]: 3,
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
          [WS_METHODS.mcpGatewayServers]: 4,
          [WS_METHODS.mcpServerIcons]: 3,
        }),

        Server.bumpMcpGatewayRevision(host),
        Server.expectAtom(host, "mcpGatewayServers"),
        Server.expectAtom(host, "mcpServerIcons"),
        Server.expectRpc(host, {
          [WS_METHODS.toolsList]: 3,
          [WS_METHODS.mcpGatewayServers]: 5,
          [WS_METHODS.mcpServerIcons]: 4,
        }),

        // Toggling Meituan integration refetches toolsList without touching the MCP gateway.
        Server.pushSettings(host, { ...v2Settings, meituanIntegrationEnabled: true }),
        Server.expectAtom(host, "toolsList"),
        Server.expectRpc(host, {
          [WS_METHODS.toolsList]: 4,
          [WS_METHODS.mcpGatewayServers]: 5,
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
        Server.pushSettings(host, { ...baseSettings, mcpGatewayEnabled: true }),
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
