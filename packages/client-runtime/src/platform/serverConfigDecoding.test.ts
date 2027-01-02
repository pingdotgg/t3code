import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ServerConfig, serverConfigSnapshotDigest } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "@t3tools/contracts/settings";
import { expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { oncePerValue } from "./jsonRowReader.ts";
import {
  decodeStoredServerConfig,
  readStoredProvider,
  StoredServerConfig,
  storedServerConfig,
} from "./serverConfigDecoding.ts";
import {
  keepsServerConfigDigest,
  nameServerConfig,
  serverConfigDigest,
} from "./serverConfigDigest.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
const encodeServerSettings = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
const decodeWithContract = Schema.decodeUnknownEffect(Schema.fromJsonString(StoredServerConfig));

const model = {
  slug: "gpt-5.4",
  name: " GPT-5.4 ",
  isCustom: false,
  capabilities: { optionDescriptors: [{ id: "fastMode", label: "Fast", type: "boolean" }] },
};
// Omits slashCommands and skills, which rows from older versions lack.
const provider = {
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: "1.0.0",
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-07-29T12:00:00.000Z",
  models: [model],
};

// As this app stores one, so the fast reader takes it without the codec.
const storedProvider = {
  ...provider,
  instanceId: "stored",
  setup: { canAuthenticate: true, canInstall: false, documentationUrl: "https://example.test" },
  supportedRuntimeModes: ["full-access"],
  models: [
    {
      ...model,
      name: "GPT-5.4",
      aliases: ["gpt"],
      capabilities: {
        optionDescriptors: [
          {
            id: "effort",
            label: "Effort",
            type: "select",
            options: [{ id: "low", label: "Low", isDefault: true }],
            currentValue: "low",
          },
        ],
      },
    },
    { ...model, name: "Profile", capabilities: { optionProfileId: "profile-1" } },
    { ...model, name: "None", capabilities: null },
  ],
  slashCommands: [{ name: "compact", description: "Compact" }],
  skills: [{ name: "review", path: "/skills/review", enabled: true }],
  catalogDigest: "digest-1",
  versionAdvisory: {
    status: "current",
    currentVersion: "1.0.0",
    latestVersion: "1.0.0",
    updateCommand: null,
    canUpdate: false,
    checkedAt: null,
    message: null,
  },
};

const ENVIRONMENT = {
  environmentId: ENVIRONMENT_ID,
  label: "Host",
  platform: { os: "linux", arch: "x64" },
  serverVersion: "1.0.0",
  capabilities: { repositoryIdentity: true },
};
const storedConfig = (providers: ReadonlyArray<unknown>, extra: object = {}) =>
  JSON.stringify({
    schemaVersion: 1,
    environmentId: ENVIRONMENT_ID,
    config: {
      environment: ENVIRONMENT,
      auth: {
        policy: "loopback-browser",
        bootstrapMethods: [],
        sessionMethods: ["browser-session-cookie"],
        sessionCookieName: "t3_session",
      },
      cwd: "/repo",
      keybindingsConfigPath: "/tmp/keybindings.json",
      keybindings: [],
      issues: [],
      providers,
      availableEditors: [],
      observability: {
        logsDirectoryPath: "/tmp/logs",
        localTracingEnabled: false,
        otlpTracesEnabled: false,
        otlpMetricsEnabled: false,
        otlpLogsEnabled: false,
      },
      settings: {},
      ...extra,
    },
  });

it.effect("reads stored providers as the server config contract does", () =>
  Effect.gen(function* () {
    const raw = storedConfig([
      { ...provider, status: "added-by-a-newer-server" },
      provider,
      null,
      { ...provider, models: [model, { ...model, name: 1 }] },
      {
        ...provider,
        instanceId: "claude",
        skills: [{ name: "review", path: "/skills/review", enabled: true }],
      },
      storedProvider,
    ]);

    const config = Option.getOrThrow(yield* decodeStoredServerConfig(raw, ENVIRONMENT_ID));
    expect(config).toStrictEqual((yield* decodeWithContract(raw)).config);
    expect(config.providers.map(({ instanceId }) => instanceId)).toEqual([
      "codex",
      "claude",
      "stored",
    ]);
    expect(readStoredProvider(storedProvider)).toBeDefined();
  }),
);

it.effect(
  "decodes what the configs of several machines share once, and still checks each one",
  () =>
    Effect.gen(function* () {
      const settings = encodeServerSettings(DEFAULT_SERVER_SETTINGS) as object;
      const capabilities = { repositoryIdentity: true, threadForceStop: true };
      const configOf = (label: string, extra: object = {}) =>
        storedConfig([storedProvider], {
          environment: { ...ENVIRONMENT, label, capabilities },
          hostname: label,
          settings: { ...settings, worktreesDirectory: `/worktrees/${label}` },
          ...extra,
        });
      const configs: Array<ServerConfig> = [];
      for (const raw of [
        configOf("First"),
        configOf("Second"),
        // An optional field that is missing, one that is null, and defaults that fill in.
        configOf("1", { hostname: undefined, settings: { favorites: null } }),
        configOf("Third", { cwd: "1", availableEditors: ["vscode", "newer-editor"] }),
      ]) {
        const config = Option.getOrThrow(yield* decodeStoredServerConfig(raw, ENVIRONMENT_ID));
        expect(config).toStrictEqual((yield* decodeWithContract(raw)).config);
        configs.push(config);
      }
      const [first, second] = configs;
      expect(second!.environment.capabilities).toBe(first!.environment.capabilities);
      expect(second!.settings.snoozePresets).toBe(first!.settings.snoozePresets);
      expect(second!.providers[0]!.models).toBe(first!.providers[0]!.models);

      for (const invalid of [
        { cwd: undefined },
        { cwd: 1 },
        { cwd: "" },
        { environment: { ...ENVIRONMENT, label: 1 } },
        { environment: [] },
        { settings: null },
        { settings: { ...settings, worktreesDirectory: 1 } },
        { providers: {} },
        { threadFind: "true" },
      ]) {
        const raw = configOf("First", invalid);
        const read = yield* Effect.flip(decodeStoredServerConfig(raw, ENVIRONMENT_ID));
        yield* Effect.flip(decodeWithContract(raw));
        expect(Schema.isSchemaError(read), JSON.stringify(invalid)).toBe(true);
      }
    }),
);

it("decodes equal values once, and tells null from a list with it", () => {
  const decode = vi.fn((value: unknown) => JSON.stringify(value));
  const read = oncePerValue(decode);
  const values = [null, [null], "null", 1, "1", { a: 1 }];
  for (const value of [...values, ...structuredClone(values)]) {
    expect(read(value)).toBe(JSON.stringify(value));
  }
  expect(decode).toHaveBeenCalledTimes(values.length);
});

it.effect("keeps a stored digest only for a config that it read completely", () =>
  Effect.gen(function* () {
    const digest = "00112233445566aa";
    const decode = (providers: ReadonlyArray<unknown>, extra?: object) =>
      decodeStoredServerConfig(
        JSON.stringify({ ...JSON.parse(storedConfig(providers, extra)), digest }),
        ENVIRONMENT_ID,
      ).pipe(Effect.map(Option.getOrThrow));
    // A host that checked its providers again, which is all that changed.
    const savedDigest = (config: ServerConfig) => {
      const restamped = {
        ...config,
        providers: config.providers.map((entry) => ({
          ...entry,
          checkedAt: "2026-07-29T13:00:00.000Z",
        })),
      };
      return {
        stored: storedServerConfig(ENVIRONMENT_ID, restamped, config).digest,
        computed: serverConfigSnapshotDigest(restamped),
      };
    };
    const settings = encodeServerSettings(DEFAULT_SERVER_SETTINGS) as object;
    for (const complete of [
      // Read by the codec, for the lists that an older version left out.
      yield* decode([storedProvider, { ...provider, models: storedProvider.models }]),
      yield* decode([storedProvider], { settings, availableEditors: ["vscode"] }),
    ]) {
      expect(savedDigest(complete).stored).toBe(digest);
    }
    // What another app version stored and this one cannot read.
    const unreadable = { ...storedProvider, instanceId: "newer", status: "newer-status" };
    const [described] = storedProvider.models;
    const withModel = (capabilities: object, extra: object = {}) =>
      decode([{ ...storedProvider, models: [{ ...described, ...extra, capabilities }] }]);
    const incomplete = {
      "runtime mode": yield* decode([
        { ...storedProvider, supportedRuntimeModes: ["full-access", "newer-mode"] },
      ]),
      "setup field": yield* decode([
        { ...storedProvider, setup: { ...storedProvider.setup, newerField: true } },
      ]),
      "model field": yield* withModel(described!.capabilities!, { newerField: true }),
      "model option": yield* withModel({
        optionDescriptors: [{ id: "newer", label: "Newer", type: "newer-type" }],
      }),
      editor: yield* decode([storedProvider], { availableEditors: ["vscode", "newer-editor"] }),
      "nested config field": yield* decode([storedProvider], {
        environment: { ...ENVIRONMENT, platform: { ...ENVIRONMENT.platform, newerField: true } },
      }),
      provider: yield* decode([storedProvider, unreadable]),
      "provider field": yield* decode([{ ...storedProvider, newerField: true }]),
      "config field": yield* decode([storedProvider], { newerField: true }),
      setting: yield* decode([storedProvider], { settings: { ...settings, newerField: true } }),
    };
    for (const [missing, config] of Object.entries(incomplete)) {
      const { stored, computed } = savedDigest(config);
      expect(stored, missing).toBe(computed);
    }
  }),
);

const encodeStored = Schema.encodeEffect(Schema.fromJsonString(StoredServerConfig));

it.effect("keeps a host's digest only for the content it names and the decoder that read it", () =>
  Effect.gen(function* () {
    const environmentId = EnvironmentId.make("environment-host-digest");
    const load = (raw: string) =>
      decodeStoredServerConfig(raw, environmentId).pipe(Effect.map(Option.getOrThrow));
    const received = yield* load(
      storedConfig([storedProvider], {
        environment: { ...ENVIRONMENT, environmentId },
      }).replaceAll(ENVIRONMENT_ID, environmentId),
    );
    const hostDigest = "ffeeddccbbaa9988";
    storedServerConfig(environmentId, received);
    nameServerConfig(received, hostDigest);
    // The same content must be saved again under the host's digest.
    expect(keepsServerConfigDigest(received, { ...received })).toBe(false);

    const raw = yield* encodeStored(storedServerConfig(environmentId, { ...received }));
    expect(serverConfigDigest(yield* load(raw))).toBe(hostDigest);
    // App versions from before host digests read this one.
    expect(JSON.parse(raw).digest).toBe(serverConfigSnapshotDigest(received));

    const updated = { ...received, cwd: "/changed-live" };
    expect(storedServerConfig(environmentId, updated, received)).toEqual({
      schemaVersion: 1,
      environmentId,
      config: updated,
      digest: serverConfigSnapshotDigest(updated),
    });
    expect(keepsServerConfigDigest(updated, { ...updated })).toBe(true);

    // Another app version can have dropped fields that this one reads.
    const row = JSON.parse(raw);
    const other = yield* load(
      JSON.stringify({
        ...row,
        config: { ...row.config, cwd: updated.cwd },
        digest: serverConfigSnapshotDigest(updated),
        hostDigest: { digest: hostDigest, decoder: "other" },
      }),
    );
    expect(serverConfigDigest(other)).toBe(serverConfigSnapshotDigest(updated));
  }),
);
