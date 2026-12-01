import {
  AuthEnvironmentMaintainScope,
  AuthProvidersManageScope,
  AuthTerminalOperateScope,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderInstanceEnvironmentVariableName,
  SecretProviderId,
  resolveProjectProviderInstanceEnabled,
  type PluginManifest,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it as effectIt } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { describe, expect, it } from "vite-plus/test";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PluginCatalog from "../plugins/PluginCatalog.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettingsModule from "../serverSettings.ts";
import type { ServerSettings } from "@t3tools/contracts";

import {
  activeCatalogProviderToolBindings,
  withCatalogProviderToolBindings,
} from "../plugins/providerToolBindings.ts";
import { deriveProviderInstanceConfigMap } from "./ProviderInstanceRegistryHydration.ts";
import { withPluginProviderInstances } from "./pluginProviderInstances.ts";

describe("withPluginProviderInstances", () => {
  it("routes through local ACP only while the owning plugin is enabled", () => {
    const plugin: PluginManifest = {
      apiVersion: 1,
      id: "deepseek-harness",
      name: "DeepSeek Harness",
      version: "1.0.0",
      contributes: {
        providers: [
          { id: "acp", name: "DeepSeek Harness", command: "dsh", args: ["--profile", "acp"] },
        ],
      },
    };
    const settings = withPluginProviderInstances(DEFAULT_SERVER_SETTINGS, [plugin]);
    const id = ProviderInstanceId.make(Object.keys(settings.providerInstances)[0]!);
    const instance = settings.providerInstances[id];
    expect(instance).toMatchObject({
      driver: "acpRegistry",
      displayName: "DeepSeek Harness",
      config: { source: "local", commandPath: "dsh", commandArgs: ["--profile", "acp"] },
    });
    expect(resolveProjectProviderInstanceEnabled(settings, null, id)).toBe(true);

    const projectId = ProjectId.make("project-a");
    const stored = {
      ...DEFAULT_SERVER_SETTINGS,
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [id]: { enabled: true } } },
      },
      providerInstances: {
        [id]: {
          driver: ProviderDriverKind.make("codex"),
          displayName: "Personal",
          config: { commandPath: "other", source: "registry", authMethodId: "manual" },
        },
      },
    };
    const disabled = withPluginProviderInstances(stored, []);
    expect(disabled.providerInstances[id]).toBeUndefined();
    expect(resolveProjectProviderInstanceEnabled(disabled, null, id)).toBe(false);
    expect(resolveProjectProviderInstanceEnabled(disabled, projectId, id)).toBe(false);
    expect(withPluginProviderInstances(stored, [plugin]).providerInstances[id]).toMatchObject({
      driver: "acpRegistry",
      displayName: "Personal",
      config: {
        source: "local",
        authMethodId: "manual",
        commandPath: "dsh",
        commandArgs: ["--profile", "acp"],
      },
    });
  });
});

const layerSettingsWithPlugins = ServerSettingsModule.layer.pipe(
  Layer.provideMerge(PluginCatalog.layer),
  Layer.provide(ServerSecretStore.layer),
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-plugin-instances-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

effectIt.effect("publishes ACP providers as their plugins are enabled and disabled", () =>
  Effect.gen(function* () {
    const plugins = yield* PluginCatalog.PluginCatalog;
    const service = yield* ServerSettingsModule.ServerSettingsService;
    const scopes = [
      AuthEnvironmentMaintainScope,
      AuthProvidersManageScope,
      AuthTerminalOperateScope,
    ];
    const id = "deepseek-harness";
    yield* plugins.install({ source: "catalog", id }, scopes);

    const findInstance = (settings: ServerSettings) =>
      Object.entries(settings.providerInstances).find(
        ([, instance]) => instance.displayName === "DeepSeek Harness",
      );
    assert.isUndefined(findInstance(yield* service.getSettings));
    const changes = yield* service.subscribeChanges;
    yield* plugins.setEnabled({ id, enabled: true }, scopes);
    const enabled = yield* changes.pipe(
      Stream.filter((settings) => findInstance(settings) !== undefined),
      Stream.runHead,
    );
    const instance = findInstance(Option.getOrThrow(enabled));
    assert.deepInclude(instance?.[1].config, { source: "local", commandPath: "dsh" });

    const disabledChanges = yield* service.subscribeChanges;
    yield* plugins.setEnabled({ id, enabled: false }, scopes);
    const disabled = yield* disabledChanges.pipe(
      Stream.filter((settings) => findInstance(settings) === undefined),
      Stream.runHead,
    );
    assert.isUndefined(findInstance(Option.getOrThrow(disabled)));
  }).pipe(Effect.provide(layerSettingsWithPlugins)),
);

it("binds an OpenRouter reference only to an OpenCode account while the plugin is active", () => {
  const instanceId = ProviderInstanceId.make("opencode");
  const environment = [
    {
      name: ProviderInstanceEnvironmentVariableName.make("OPENROUTER_API_KEY"),
      value: "existing",
      sensitive: true,
    },
  ];
  const settings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: {
      [instanceId]: { driver: ProviderDriverKind.make("opencode"), environment },
    },
  };
  const secret = {
    provider: SecretProviderId.make("personal"),
    reference: "op://personal/OpenRouter/key",
  };
  const plugin: PluginManifest = {
    apiVersion: 1,
    id: "keyring",
    name: "Keyring",
    version: "1",
    contributes: { providerTools: { openRouter: [{ instanceId, secret }] } },
  };
  expect(
    withPluginProviderInstances(settings, [plugin]).providerInstances[instanceId]?.environment,
  ).toEqual([{ name: "OPENROUTER_API_KEY", value: secret, sensitive: true }]);
  expect(
    withPluginProviderInstances(settings, []).providerInstances[instanceId]?.environment,
  ).toEqual(environment);
});

effectIt.live(
  "applies live host settings to four installed catalog templates and removes them on disable",
  () =>
    Effect.gen(function* () {
      const plugins = yield* PluginCatalog.PluginCatalog;
      const service = yield* ServerSettingsModule.ServerSettingsService;
      const { settingsPath } = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const commonScopes = [AuthEnvironmentMaintainScope, AuthProvidersManageScope];
      const scopes = [...commonScopes, AuthTerminalOperateScope];
      const ids = [
        "openrouter-keyring",
        "account-pools",
        "roles-and-models",
        "direnv-providers",
      ] as const;
      const denied = yield* plugins
        .install({ source: "catalog", id: "direnv-providers" }, commonScopes)
        .pipe(Effect.flip);
      assert.equal(denied._tag, "EnvironmentAuthorizationError");
      yield* service.start;
      for (const id of ids) {
        yield* plugins.install({ source: "catalog", id }, scopes);
        yield* plugins.setEnabled({ id, enabled: true }, scopes);
      }
      const bindings = {
        "openrouter-keyring": {
          openRouter: [
            {
              instanceId: ProviderInstanceId.make("opencode"),
              secret: { provider: SecretProviderId.make("vault"), reference: "op://private/key" },
            },
          ],
        },
        "account-pools": {
          accountPools: [
            {
              members: [ProviderInstanceId.make("codex"), ProviderInstanceId.make("codex_backup")],
            },
          ],
        },
        "roles-and-models": {
          roles: [
            {
              role: "review" as const,
              selection: { instanceId: ProviderInstanceId.make("codex"), model: "example" },
            },
          ],
        },
        "direnv-providers": { direnvProjects: ["/private/checkout"] },
      };
      const changes = yield* service.subscribeChanges;
      yield* fs.writeFileString(settingsPath, JSON.stringify({ pluginProviderTools: bindings }));
      const ready = Option.getOrThrow(
        yield* changes.pipe(
          Stream.filter(
            (settings) =>
              !!settings.pluginProviderTools?.["direnv-providers"] &&
              Object.keys(settings.pluginProviderTools).length === ids.length,
          ),
          Stream.runHead,
        ),
      );
      assert.deepEqual(ready.pluginProviderTools, bindings);
      const opencode = ProviderInstanceId.make("opencode");
      assert.deepEqual(deriveProviderInstanceConfigMap(ready)[opencode]?.environment, [
        {
          name: "OPENROUTER_API_KEY",
          sensitive: true,
          value: bindings["openrouter-keyring"].openRouter[0]!.secret,
        },
      ]);
      const tools = withCatalogProviderToolBindings(yield* plugins.listEnabled, ready);
      assert.deepEqual(
        tools.find(({ id }) => id === "account-pools")?.contributes?.providerTools?.accountPools,
        bindings["account-pools"].accountPools,
      );
      assert.deepEqual(
        tools.find(({ id }) => id === "roles-and-models")?.contributes?.providerTools?.roles,
        bindings["roles-and-models"].roles,
      );
      assert.deepEqual(
        tools.find(({ id }) => id === "direnv-providers")?.contributes?.providerTools
          ?.direnvProjects,
        bindings["direnv-providers"].direnvProjects,
      );
      const client = ServerSettingsModule.redactServerSettingsForClient(ready, {
        secretReferences: true,
      });
      assert.isUndefined(client.pluginProviderTools);
      assert.isUndefined(client.providerInstances[opencode]?.environment);

      const disabledChanges = yield* service.subscribeChanges;
      for (const id of ids) yield* plugins.setEnabled({ id, enabled: false }, scopes);
      const disabled = Option.getOrThrow(
        yield* disabledChanges.pipe(
          Stream.filter(
            (settings) =>
              !!settings.pluginProviderTools &&
              Object.keys(settings.pluginProviderTools).length === 0,
          ),
          Stream.runHead,
        ),
      );
      assert.isUndefined(deriveProviderInstanceConfigMap(disabled)[opencode]?.environment);
      assert.deepEqual(
        (JSON.parse(yield* fs.readFileString(settingsPath)) as { pluginProviderTools: unknown })
          .pluginProviderTools,
        bindings,
      );
    }).pipe(Effect.provide(layerSettingsWithPlugins)),
);

it("binds a different catalog plugin ID only to its declared provider capabilities", () => {
  const plugin: PluginManifest = {
    id: "example.workspace-env",
    name: "Workspace environment",
    apiVersion: 1,
    version: "1",
    contributes: { providerTools: { direnvProjects: [] } },
  };
  const config = {
    [plugin.id]: {
      direnvProjects: ["/approved"],
      accountPools: [
        { members: [ProviderInstanceId.make("codex"), ProviderInstanceId.make("backup")] },
      ],
    },
  };
  const policy = { openRouterAllowed: true, direnvAllowed: true };
  expect(activeCatalogProviderToolBindings(config, [plugin], new Set(), policy)).toEqual({});
  const bindings = activeCatalogProviderToolBindings(
    config,
    [plugin],
    new Set([plugin.id]),
    policy,
  );
  expect(bindings).toEqual({ [plugin.id]: { direnvProjects: ["/approved"] } });
  expect(
    withCatalogProviderToolBindings([plugin], {
      ...DEFAULT_SERVER_SETTINGS,
      pluginProviderTools: bindings,
    })[0]?.contributes?.providerTools,
  ).toEqual({ direnvProjects: ["/approved"] });
});
