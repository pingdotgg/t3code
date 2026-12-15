import {
  DEFAULT_SERVER_SETTINGS,
  ServerSelfUpdateError,
  UsageLimitSourceId,
  type ServerLifecycleLegacyThreadMigrationPayload,
  type ServerSelfUpdateOutcome,
  type ServerSettings,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";

import * as Story from "../testkit/story/Story.ts";

const { Server } = Story;

describe("Spec: Server Config, Lifecycle, Updates, Telemetry, and MCP/Tools", () => {
  it.effect(
    "covers accepted server update recovery matrix across methods, loss modes, track mismatch, and cancel",
    () => {
      const bootHost = Server.updateHost("env-update-boot", "boot-service");
      const respawnHost = Server.updateHost("env-update-respawn", "respawn");
      const desktopStreamHost = Server.updateHost("env-update-desktop-stream", "desktop-managed");
      const desktopUnaryHost = Server.updateHost(
        "env-update-desktop-unary",
        "desktop-managed",
        false,
      );
      const hosts = [bootHost, respawnHost, desktopStreamHost, desktopUnaryHost] as const;

      const trackMismatch = new ServerSelfUpdateError({
        reason:
          "This Stable build can't update from the Nightly track on its own. Switch the update track back to Stable, or use Review beside Update track to retry the switch to Nightly.",
        trackMismatch: { buildChannel: "latest", savedChannel: "nightly" },
      });

      const matrix = [
        { host: bootHost, loss: "cancel", resumes: false },
        { host: bootHost, loss: "no_progress", resumes: false },
        { host: bootHost, loss: "server_error", resumes: false },
        { host: bootHost, loss: "interrupt", resumes: true },
        { host: bootHost, loss: "socket", resumes: true },
        { host: respawnHost, loss: "socket", resumes: true },
        { host: desktopStreamHost, loss: "track_mismatch", resumes: false },
        { host: desktopUnaryHost, loss: "track_mismatch", unary: true, resumes: false },
        { host: desktopStreamHost, loss: "socket", resumes: false },
      ] as const;

      return Story.make({ name: "server-update-recovery-matrix", hosts })(
        Server.connect(hosts),
        ...matrix.flatMap((scenario) => {
          const { host, loss, resumes } = scenario;
          const unary = "unary" in scenario && scenario.unary;
          return [
            Server.configureUpdateLoss(host, {
              fromVersion: "0.0.30",
              loss,
              ...(loss === "track_mismatch" ? { trackMismatch } : {}),
            }),
            Server.startUpdate(host, "0.0.31"),
            !unary && loss !== "no_progress" && Server.awaitUpdateInstalling(host),
            loss === "cancel"
              ? Server.cancelUpdate(host)
              : Server.releaseUpdateLoss(host, { loss, reconnect: loss === "socket" && resumes }),
            loss !== "cancel" &&
              !resumes &&
              Server.expectUpdateFailed(host, {
                assertNotObserving: true,
                allowInterruptIdle: loss === "socket",
                ...(loss === "track_mismatch"
                  ? { trackMismatchMessage: trackMismatch.message }
                  : {}),
              }),
            loss !== "cancel" && resumes && Server.expectUpdateResuming(host),
            loss !== "cancel" &&
              resumes &&
              Server.pushUpdateReady(host, "0.0.30", { awaitOldObserved: true }),
            loss !== "cancel" && resumes && Server.expectUpdateState(host, { status: "running" }),
            loss !== "cancel" && resumes && Server.pushUpdateReady(host, "0.0.31"),
            loss !== "cancel" && resumes && Server.expectUpdateSucceeded(host),
          ];
        }),
      );
    },
  );

  it.effect(
    "enforces launcher uncommitted-resume failure and waits for outcome across baseline-to-request reconnect",
    () => {
      const host = Server.updateHost("env-launcher-resume", "boot-service");

      return Story.make({ name: "launcher-update-resume-semantics", hosts: [host] })(
        Server.connect(host, { interceptLifecycleClose: true }),

        // 1. Replacement server returning without matching updateOutcome fails promptly.
        Server.configureLauncherUpdate(host, {
          secondReadyAt: "2026-08-01T00:00:00.000Z",
        }),
        Server.startUpdate(host, "0.0.31"),
        Server.awaitResumeSubscribed(host),
        Story.advance("1 second"),
        Server.expectUpdateResuming(host),
        Story.advance("1 minute"),
        Server.expectUpdateFailed(host, { exactState: Server.UNCOMMITTED_RESUME }),

        // 2. Real supervisor reconnect between baseline lifecycle read and update request.
        Server.configureLauncherUpdate(host, {
          secondReadyAt: "2026-08-01T00:01:00.000Z",
          finalOutcome: {
            id: "update-1",
            fromVersion: "0.0.30",
            targetVersion: "0.0.31",
            status: "committed",
          },
          interceptBaseline: true,
        }),
        Server.startUpdate(host, "0.0.31"),
        Server.awaitBaselineLifecycleClosing(),
        Server.reconnect(host),
        Server.releaseBaselineLifecycleClosing(),
        Server.awaitResumeSubscribed(host, { expectedRequestSockets: [1] }),
        Story.advance("1 second"),
        Server.expectUpdateResuming(host),
        Story.advance("1 minute"),
        Server.expectUpdateSucceeded(host),
      );
    },
  );

  it.effect(
    "starts from cached config, writes only changed live projections, and caches provider machine catalogs by digest",
    () => {
      const slashCommands = [{ name: "compact" }];
      const newerCommands = [{ name: "new" }];
      const providersFor = (claudeDigest = "d1") => [
        Server.provider("claudeAgent", "claudeAgent", { catalogDigest: claudeDigest }),
        Server.provider("codex", "codex", { catalogDigest: "c1" }),
        Server.provider("cursor", "cursor", { catalogDigest: "t1" }),
      ];

      const cleanHost = Server.host("env-config-clean", {
        label: "Clean Cache Host",
        httpBaseUrl: "https://clean-cache.example.test",
        serverConfig: {
          keybindingsConfigPath: "/cached/keybindings.json",
          providers: providersFor("d1"),
        },
      });
      const dirtyHost = Server.host("env-config-dirty", {
        label: "Dirty Cache Host",
        httpBaseUrl: "https://dirty-cache.example.test",
        serverConfig: { keybindingsConfigPath: "/live/keybindings.json" },
      });

      return Story.make({
        name: "config-cache-persistence-and-catalog-digests",
        hosts: [cleanHost, dirtyHost],
      })(
        // Seed caches and defer live config snapshots on both hosts before connecting.
        Server.seedConfigCache(cleanHost, {
          keybindingsConfigPath: "/cached/keybindings.json",
          providers: providersFor("d1"),
        }),
        Server.seedConfigCache(dirtyHost, {
          keybindingsConfigPath: "/cached/keybindings.json",
        }),
        Server.holdConfig(cleanHost),
        Server.holdConfig(dirtyHost),
        Story.Client.registerBearer(cleanHost),
        Story.Client.registerBearer(dirtyHost),
        Server.bootAtoms({
          atomOptions: {
            environmentThemes: true,
            usageLimitSources: true,
            providerCatalogDigests: true,
          },
        }),
        Server.mountConfig([cleanHost, dirtyHost]),

        // Both hydrate immediately from cache with zero saves.
        Server.expectConfigProjection(cleanHost, {
          source: "cache",
          keybindingsConfigPath: "/cached/keybindings.json",
        }),
        Server.expectConfigProjection(dirtyHost, {
          source: "cache",
          keybindingsConfigPath: "/cached/keybindings.json",
        }),
        Server.expectConfigSaves(0),

        // Unchanged live config does not persist.
        Server.releaseConfig(cleanHost),
        Server.expectConfigProjection(cleanHost, {
          source: "live",
          keybindingsConfigPath: "/cached/keybindings.json",
        }),
        Story.advance("10 seconds"),
        Server.expectConfigSaves(0),

        // Changed live config persists once.
        Server.releaseConfig(dirtyHost),
        Server.expectConfigProjection(dirtyHost, {
          source: "live",
          keybindingsConfigPath: "/live/keybindings.json",
        }),
        Story.advance("10 seconds"),
        Server.expectConfigSaves(1, {
          host: dirtyHost,
          keybindingsConfigPath: "/live/keybindings.json",
        }),

        // Provider machine-catalog digest caching on cleanHost.
        Server.enableProviderRefresh(cleanHost),
        Server.refreshProvider(
          cleanHost,
          { instanceId: "claudeAgent", cwd: "/repo" },
          Server.provider("claudeAgent", "claudeAgent", { catalogDigest: "d1", slashCommands }),
        ),
        Server.expectConfig(
          cleanHost,
          "claudeAgent catalog d1 loaded",
          (cfg) => {
            expect(cfg.providers[0]?.slashCommands).toEqual(slashCommands);
          },
          { awaitPredicate: (cfg) => cfg.providers[0]?.loadedCatalogDigest === "d1" },
        ),
        Story.advance("10 seconds"),
        Server.expectCachedConfig(cleanHost, "catalog d1 persisted to cache", (cached) => {
          expect(cached?.providers[0]).toMatchObject({
            slashCommands,
            loadedCatalogDigest: "d1",
          });
        }),

        // Cached digest survives reconnect.
        Server.reconnect(cleanHost),
        Server.pushConfigSnapshot(cleanHost, (current) => ({
          ...current,
          keybindingsConfigPath: "/reconnected/keybindings.json",
          providers: providersFor("d1"),
        })),
        Server.expectConfig(
          cleanHost,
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
        Server.refreshProvider(
          cleanHost,
          { instanceId: "claudeAgent", cwd: "/repo" },
          Server.provider("claudeAgent", "claudeAgent", {
            catalogDigest: "d0",
            slashCommands: [{ name: "old" }],
          }),
        ),
        Server.refreshProvider(
          cleanHost,
          { instanceId: "codex", cwd: "/repo" },
          Server.provider("codex", "codex", { catalogDigest: "c1" }),
        ),
        Server.expectConfig(
          cleanHost,
          "stale digest d0 ignored",
          (cfg) => {
            expect(cfg.providers[0]).toMatchObject({
              slashCommands,
              loadedCatalogDigest: "d1",
            });
          },
          { awaitPredicate: (cfg) => cfg.providers[1]?.loadedCatalogDigest === "c1" },
        ),

        Server.refreshProvider(
          cleanHost,
          { instanceId: "claudeAgent", cwd: "/repo" },
          Server.provider("claudeAgent", "claudeAgent", {
            catalogDigest: "d2",
            slashCommands: newerCommands,
          }),
        ),
        Server.refreshProvider(
          cleanHost,
          { instanceId: "cursor", cwd: "/repo" },
          Server.provider("cursor", "cursor", { catalogDigest: "t1" }),
        ),
        Server.expectConfig(
          cleanHost,
          "newer digest d2 held until server config advances",
          (cfg) => {
            expect(cfg.providers[0]).toMatchObject({ loadedCatalogDigest: "d1" });
          },
          { awaitPredicate: (cfg) => cfg.providers[2]?.loadedCatalogDigest === "t1" },
        ),

        Server.pushConfigSnapshot(cleanHost, (current) => ({
          ...current,
          providers: providersFor("d2"),
        })),
        Server.expectConfig(
          cleanHost,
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
    "shares one subscribeServerLifecycle stream, resets welcome on reconnect, and polls liveHostResources every 15s",
    () => {
      const host = Server.host("env-lifecycle-and-resources", {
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

      return Story.make({ name: "lifecycle-stream-and-host-resources", hosts: [host] })(
        Server.connect(host, { mountLiveConfig: false }),
        Server.enableQueuedLifecycle(host),
        Server.mountLifecycleAtoms(host),
        Server.awaitLifecycleSubscribed(host, 1),

        // Single shared stream delivers welcome, ready(outcome), and migration without extra welcome notifies.
        Server.pushLifecycleEvent(host, 1, (environment) => ({
          version: 1,
          sequence: 1,
          type: "welcome",
          payload: { environment, cwd: "/first", projectName: "first" },
        })),
        Server.expectWelcome(host, (environment) => ({
          environment,
          cwd: "/first",
          projectName: "first",
        })),

        Server.pushLifecycleEvent(host, 1, (environment) => ({
          version: 1,
          sequence: 2,
          type: "ready",
          payload: {
            at: "2026-08-01T00:00:00.000Z",
            environment,
            updateOutcome: outcome,
          },
        })),
        Server.pushLifecycleEvent(host, 1, () => ({
          version: 1,
          sequence: 3,
          type: "legacyThreadMigration",
          payload: migration,
        })),
        Server.expectUpdateOutcome(host, outcome),
        Server.expectLegacyThreadMigration(host, migration),
        Server.expectWelcomeQuiet(host, { subscribeCalls: 1 }),

        // Reconnect resets welcome to Initial, opens a fresh lifecycle stream, and ignores stale queue events.
        Server.reconnect(host, { awaitWelcomeReset: true }),
        Server.awaitLifecycleSubscribed(host, 2),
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
        Server.expectWelcome(host, (environment) => ({
          environment,
          cwd: "/second",
          projectName: "second",
        })),

        // Scoped 15s liveHostResources polling stops immediately on unmount.
        Server.useFakePollingTimers(),
        Server.enableHostResources(host),
        Server.mountHostResources(host),
        Server.expectHostResources(host, { sampledAt: 0, reads: 1 }),
        Server.advancePollingTimers(5_000),
        Server.expectHostResources(host, { reads: 1 }),
        Server.advancePollingTimers(9_999),
        Server.expectHostResources(host, { reads: 1 }),
        Server.advancePollingTimers(1),
        Server.expectHostResources(host, { sampledAt: 1, reads: 2 }),
        Server.unmountHostResources(host),
        Server.advancePollingTimers(30_000),
        Server.expectHostResources(host, { reads: 2 }),
        Server.restorePollingTimers(),
      );
    },
  );

  it.effect(
    "selectively invalidates toolsList, mcpGatewayServers, and mcpServerIcons on config changes and revision bumps",
    () => {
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
      const host = Server.host("env-mcp-and-tools", {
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

      return Story.make({
        name: "mcp-icons-and-tools-selective-invalidation",
        hosts: [host],
      })(
        Server.connect(host, {
          atomOptions: { usageLimitSources: true },
          microtaskScheduler: true,
        }),
        Server.enableMcpAndTools(host),
        Server.mountMcpAndTools(host),
        Server.expectMcpCalls(host, { tools: 1, gateway: 1, icons: 1 }),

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
        Server.expectMcpCalls(host, { tools: 1, gateway: 1, icons: 1 }),

        // Skill toggle refetches only toolsList.
        Server.pushSettings(host, skillToggled),
        Server.awaitMcpAtoms(host, "tools"),
        Server.expectMcpCalls(host, { tools: 2, gateway: 1, icons: 1 }),

        // Toggling mcpGatewayEnabled refetches only mcpGatewayServers.
        Server.pushSettings(host, gatewayEnabled),
        Server.awaitMcpAtoms(host, "gateway"),
        Server.expectMcpCalls(host, { tools: 2, gateway: 2, icons: 1 }),

        // Changing an MCP HTTP URL refreshes gateway servers, server icons, and toolsList.
        Server.pushSettings(host, v2Settings),
        Server.awaitMcpAtoms(host, "gateway", "icons", "tools"),
        Server.expectMcpCalls(host, { tools: 3, gateway: 3, icons: 2 }),

        // Sign-in completion and manual revision bump refresh gateway + icons, leaving tools untouched.
        Server.completeMcpSignIn(host, {
          server: "linear",
          callbackUrl: "http://127.0.0.1:4321/callback?code=ok",
        }),
        Server.awaitMcpAtoms(host, "gateway", "icons"),
        Server.expectMcpCalls(host, { tools: 3, gateway: 4, icons: 3 }),

        Server.bumpMcpGatewayRevision(host),
        Server.awaitMcpAtoms(host, "gateway", "icons"),
        Server.expectMcpCalls(host, { tools: 3, gateway: 5, icons: 4 }),

        // Remounting while fresh after trigger disposal does not refetch; change while unmounted refetches once on remount.
        Server.unmountMcpGateway(host),
        Server.remountMcpGateway(host),
        Server.expectMcpCalls(host, { gateway: 5 }),

        Server.unmountMcpGateway(host),
        Server.pushSettings(host, {
          ...v2Settings,
          defaultAutoPull: false,
          mcpGatewayEnabled: false,
        }),
        Story.settle(1),
        Server.expectMcpCalls(host, { gateway: 5 }),

        Server.remountMcpGateway(host),
        Server.expectMcpCalls(host, { gateway: 6 }),
      );
    },
  );

  it.effect(
    "merges incremental leading/trailing buckets and falls back to full reads for resourceTelemetryHistory and processResourceHistory",
    () => {
      const host = Server.host("env-telemetry-history", {
        label: "Telemetry Host",
        httpBaseUrl: "https://telemetry.example.test",
      });
      const baseIso = "2026-06-17T12:00:00.000Z";
      const baseMs = Date.parse(baseIso);
      const queryInput = { windowMs: 60_000, bucketMs: 10_000 } as const;
      const responses = [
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

      return Story.make({ name: "incremental-resource-telemetry-histories", hosts: [host] })(
        Server.connect(host, { mountLiveConfig: false }),
        Server.useFakePollingTimers(),
        ...(["resourceTelemetryHistory", "processResourceHistory"] as const).flatMap((kind) => [
          Server.configureHistory(host, kind, { baseIso, responses }),
          Server.mountHistory(host, kind, queryInput),
          Server.expectHistory(host, kind, queryInput, {
            avgCpu: [99, 10, 20, 30, 40, 50, 60],
            requests: [queryInput],
          }),
          Server.advancePollingTimers(5_000),
          Server.expectHistory(host, kind, queryInput, {
            awaitFirstCpu: 12,
            incremental: false,
            avgCpu: [12, 10, 20, 30, 40, 50, 65],
            firstStartedAtMs: baseMs + 8_000,
            requests: [queryInput, { ...queryInput, sinceTimestamp: baseMs + 60_000 }],
          }),
          Server.advancePollingTimers(5_000),
          Server.expectHistory(host, kind, queryInput, {
            awaitFirstCpu: 15,
            avgCpu: [15, 20, 30, 40, 50, 66, 70],
            firstStartedAtMs: baseMs + 13_000,
            requests: [
              queryInput,
              { ...queryInput, sinceTimestamp: baseMs + 60_000 },
              { ...queryInput, sinceTimestamp: baseMs + 60_000 },
              queryInput,
            ],
          }),
          Server.unmountHistory(host),
        ]),
        Server.restorePollingTimers(),
      );
    },
  );
});
