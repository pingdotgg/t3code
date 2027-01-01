import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  decodeStoredServerConfig,
  readStoredProvider,
  StoredServerConfig,
} from "./serverConfigDecoding.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");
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

it.effect("reads stored providers as the server config contract does", () =>
  Effect.gen(function* () {
    const raw = JSON.stringify({
      schemaVersion: 1,
      environmentId: ENVIRONMENT_ID,
      config: {
        environment: {
          environmentId: ENVIRONMENT_ID,
          label: "Host",
          platform: { os: "linux", arch: "x64" },
          serverVersion: "1.0.0",
          capabilities: { repositoryIdentity: true },
        },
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
        providers: [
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
        ],
        availableEditors: [],
        observability: {
          logsDirectoryPath: "/tmp/logs",
          localTracingEnabled: false,
          otlpTracesEnabled: false,
          otlpMetricsEnabled: false,
          otlpLogsEnabled: false,
        },
        settings: {},
      },
    });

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
