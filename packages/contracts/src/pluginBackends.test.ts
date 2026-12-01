import * as Schema from "effect/Schema";
import { expect, it } from "vite-plus/test";

import { PluginManifest } from "./plugins.ts";
import { ServerSettings, ServerSettingsPatch } from "./settings.ts";

const decodeManifest = Schema.decodeUnknownSync(PluginManifest);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const decodePatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const strict = { onExcessProperty: "error" } as const;

const manifest = {
  apiVersion: 1,
  id: "fixture-backends",
  name: "Fixture backends",
  version: "1.0.0",
  contributes: {
    deviceHosts: [{ id: "phones", name: "Fixture phones", protocol: "simlock" }],
    secretProviders: [{ id: "vault", name: "Fixture vault", protocol: "one_password" }],
  },
};

it("accepts protocol declarations and rejects executable or endpoint fields", () => {
  expect(decodeManifest(manifest, strict)).toEqual(manifest);
  expect(() =>
    decodeManifest(
      {
        ...manifest,
        contributes: {
          deviceHosts: [
            { ...manifest.contributes.deviceHosts[0], gatewayUrl: "https://example.test" },
          ],
        },
      },
      strict,
    ),
  ).toThrow();
  expect(() =>
    decodeManifest(
      {
        ...manifest,
        contributes: {
          secretProviders: [{ ...manifest.contributes.secretProviders[0], protocol: "command" }],
        },
      },
      strict,
    ),
  ).toThrow();
  expect(() =>
    decodeManifest(
      {
        ...manifest,
        contributes: {
          deviceHosts: [...manifest.contributes.deviceHosts, ...manifest.contributes.deviceHosts],
        },
      },
      strict,
    ),
  ).toThrow();
});

it("keeps backend grants out of client patches and requires a secret reference for pool credentials", () => {
  const binding = {
    pluginId: manifest.id,
    contributionId: "phones",
    host: {
      kind: "simlock",
      id: "fixture-phones",
      label: "Fixture phones",
      gatewayUrl: "https://pool.example.test",
      agentToken: { provider: "fixture-vault", reference: "op://fixture/item/token" },
    },
  };
  expect(decodeSettings({ pluginDeviceHosts: [binding] }).pluginDeviceHosts?.[0]).toMatchObject(
    binding,
  );
  expect(decodePatch({ pluginDeviceHosts: [binding] })).toEqual({});
  expect(decodePatch({ pluginSecretProviders: [] })).toEqual({});
  expect(() =>
    decodeSettings({
      pluginDeviceHosts: [{ ...binding, host: { ...binding.host, agentToken: "inline-fixture" } }],
    }),
  ).toThrow();
});

it("keeps Expo session limits when the grant supplies a named credential", () => {
  const binding = {
    pluginId: manifest.id,
    contributionId: "expo",
    host: {
      kind: "eas",
      id: "fixture-expo",
      label: "Fixture Expo",
      accessToken: { provider: "fixture-vault", reference: "op://fixture/item/token" },
      idleMinutes: 5,
      maxSessionMinutes: 10,
    },
  };
  expect(decodeSettings({ pluginDeviceHosts: [binding] }).pluginDeviceHosts?.[0]).toMatchObject(
    binding,
  );
  expect(() =>
    decodeSettings({
      pluginDeviceHosts: [{ ...binding, host: { ...binding.host, idleMinutes: 10 } }],
    }),
  ).toThrow();
});

it("keeps catalog provider tool bindings file-only and ignores unrelated configuration", () => {
  const bindings = {
    "example.credentials": {
      openRouter: [
        { instanceId: "opencode", secret: { provider: "personal", reference: "op://private/key" } },
      ],
    },
    "direnv-providers": { direnvProjects: ["/absolute/checkout"] },
  };
  expect(decodeSettings({ pluginProviderTools: bindings }).pluginProviderTools).toEqual(bindings);
  expect(decodePatch({ pluginProviderTools: bindings })).toEqual({});
  expect(
    decodeSettings({
      pluginProviderTools: {
        ...bindings,
        "direnv-providers": { ...bindings["direnv-providers"], unexpected: true },
      },
    }).pluginProviderTools,
  ).toEqual(bindings);
  expect(() =>
    decodeSettings({
      pluginProviderTools: {
        "openrouter-keyring": {
          openRouter: [{ instanceId: "opencode", secret: "inline-fixture" }],
        },
      },
    }),
  ).toThrow();
});
