import {
  EnvironmentId,
  UsageLimitSourceId,
  ProviderDriverKind,
  ServerConfig,
  ServerConfigStreamEvent,
  type UsageHostChoice,
} from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { applyServerConfigProjection } from "../../state/serverConfigProjection.ts";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { latestUsageHost, selectUsageHost } from "@t3tools/shared/mtalk/usage/host";

const encodeConfig = Schema.encodeSync(ServerConfig);
const decodeConfig = Schema.decodeUnknownSync(ServerConfig);
const decodeEvent = Schema.decodeUnknownSync(ServerConfigStreamEvent);
const config = decodeConfig({
  environment: {
    environmentId: "cedar",
    label: "Cedar Mac",
    platform: { os: "darwin", arch: "arm64" },
    serverVersion: "0.0.1",
    capabilities: {},
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: [],
    sessionMethods: [],
    sessionCookieName: "test-session",
  },
  cwd: "/example/project",
  keybindingsConfigPath: "/example/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/example/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: {},
});
const choice: UsageHostChoice = {
  version: 1,
  environmentId: EnvironmentId.make("cedar"),
  label: "Cedar Mac",
  savedAt: "2026-12-04T00:00:00.000Z",
};

it("applies a host push even when settings are unchanged, carries it through ordinary pushes, and clears it", () => {
  const initial = applyServerConfigProjection(Option.none(), {
    version: 1,
    type: "snapshot",
    config,
  });
  const pushed = applyServerConfigProjection(
    initial,
    decodeEvent({
      version: 1,
      type: "settingsUpdated",
      payload: { settings: {}, mtalkUsageHost: choice },
    }),
  );
  expect(Option.getOrThrow(pushed).config.mtalkUsageHost).toEqual(choice);
  const same = applyServerConfigProjection(
    pushed,
    decodeEvent({
      version: 1,
      type: "settingsUpdated",
      payload: { settings: {}, mtalkUsageHost: { ...choice } },
    }),
  );
  expect(Option.getOrThrow(same).config).toBe(Option.getOrThrow(pushed).config);
  const eligibility = applyServerConfigProjection(same, {
    version: 1,
    type: "settingsUpdated",
    payload: { settings: config.settings, mtalkUsageHostWritable: false },
  });
  expect(Option.getOrThrow(eligibility).config.mtalkUsageHostWritable).toBe(false);
  expect(Option.getOrThrow(eligibility).config.mtalkUsageHost).toBe(
    Option.getOrThrow(pushed).config.mtalkUsageHost,
  );
  const ordinary = applyServerConfigProjection(pushed, {
    version: 1,
    type: "settingsUpdated",
    payload: { settings: config.settings },
  });
  expect(Option.getOrThrow(ordinary).config.mtalkUsageHost).toEqual(choice);
  const cleared = applyServerConfigProjection(ordinary, {
    version: 1,
    type: "settingsUpdated",
    payload: { settings: config.settings, mtalkUsageHost: null },
  });
  expect(Option.getOrThrow(cleared).config.mtalkUsageHost).toBeNull();
});
it("accepts old configs and ignores unknown host versions without failing the config stream", () => {
  expect(config.mtalkUsageHost).toBeUndefined();
  const unknown = decodeConfig({
    ...encodeConfig(config),
    mtalkUsageHost: { version: 9, futureField: true },
  });
  expect(
    latestUsageHost(new Map([[EnvironmentId.make("cedar"), { serverConfig: unknown }]])),
  ).toBeNull();
});

it("empty source projection falls back to another connected Mac with the unreadable reason", () => {
  const snapshot = applyServerConfigProjection(Option.none(), {
    version: 1,
    type: "snapshot",
    config: { ...config, mtalkUsageHost: choice },
  });
  const empty = applyServerConfigProjection(snapshot, {
    version: 1,
    type: "usageLimitSourcesUpdated",
    payload: { sources: [] },
  });
  const other = applyServerConfigProjection(snapshot, {
    version: 1,
    type: "usageLimitSourcesUpdated",
    payload: {
      sources: [
        {
          id: UsageLimitSourceId.make("hub"),
          kind: "cliproxy",
          label: "Hub",
          checkedAt: choice.savedAt,
          accounts: [
            {
              id: "birch",
              email: "birch@example.com",
              driver: ProviderDriverKind.make("codex"),
              usageLimits: {
                checkedAt: choice.savedAt,
                windows: [{ id: "weekly", kind: "weekly", label: "Weekly", usedPercent: 25 }],
              },
            },
          ],
        },
      ],
    },
  });
  expect(Option.getOrThrow(empty).config.usageLimitSources).toBeUndefined();
  const presentation = (projection: typeof empty) => ({
    entry: { target: { label: "Example Mac" } },
    connection: { phase: "connected" },
    serverConfig: Option.getOrThrow(projection).config,
  });
  const fleet = new Map([
    [EnvironmentId.make("cedar"), presentation(empty)],
    [EnvironmentId.make("birch"), presentation(other)],
  ]);
  expect(selectUsageHost(fleet).reason).toBe("unreadable");
  expect(collectLimitAccounts(fleet).map((account) => account.email)).toEqual([
    "birch@example.com",
  ]);
});
