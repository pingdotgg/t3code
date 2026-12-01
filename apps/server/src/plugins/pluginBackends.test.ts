import {
  AuthEnvironmentMaintainScope,
  AuthFilesystemReadScope,
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  LOCAL_DEVICE_HOST_ID,
  PLUGIN_MANIFEST_FILENAME,
  SecretProviderId,
  type PluginManifest,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import * as NetService from "@t3tools/shared/Net";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as DeviceHost from "../device/DeviceHost.ts";
import * as DeviceService from "../device/DeviceService.ts";
import { AGENT_DEVICE_VERSION } from "../device/DeviceToolchain.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as Secrets from "../secrets/SecretResolver.ts";
import * as Settings from "../serverSettings.ts";
import * as PluginCatalog from "./PluginCatalog.ts";

const manifest: PluginManifest = {
  apiVersion: 1,
  id: "fixture-backends",
  name: "Fixture backends",
  version: "1.0.0",
  contributes: {
    deviceHosts: [{ id: "pool", name: "Phone pool", protocol: "simlock" }],
    secretProviders: [{ id: "vault", name: "Fixture vault", protocol: "one_password" }],
  },
};
const fixtureSecret = "synthetic-secret";
const reference = {
  provider: SecretProviderId.make("fixture-vault"),
  reference: "op://fixture/item/token",
};
const grants = {
  enableDeviceSupport: true,
  simlockDeviceHostsEnabled: true,
  pluginDeviceHosts: [
    {
      pluginId: manifest.id,
      contributionId: "pool",
      host: {
        id: "fixture-pool",
        kind: "simlock",
        label: "Phone pool",
        gatewayUrl: "https://pool.example.test",
        agentToken: reference,
      },
    },
  ],
  pluginSecretProviders: [
    {
      pluginId: manifest.id,
      contributionId: "vault",
      id: reference.provider,
      kind: "one_password",
      label: "Fixture vault",
      config: { account: "fixture-account" },
    },
  ],
};

it.effect(
  "activates owner grants through the device list and secret resolver, then removes them",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const source = yield* fs.makeTempDirectoryScoped();
      const base = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(
        path.join(source, PLUGIN_MANIFEST_FILENAME),
        JSON.stringify(manifest),
      );
      const layerSettings = Settings.layer.pipe(
        Layer.provide(ServerSecretStore.layer),
        Layer.provide(ManagedPolicy.layerTest()),
        Layer.provideMerge(PluginCatalog.layer),
        Layer.provide(SqlitePersistence.layerMemory),
        Layer.provideMerge(ServerConfig.layerTest(source, base)),
      );

      yield* Effect.gen(function* () {
        const settings = yield* Settings.ServerSettingsService;
        const plugins = yield* PluginCatalog.PluginCatalog;
        const { baseDir, settingsPath } = yield* ServerConfig.ServerConfig;
        const secretResolver = yield* SecretResolver.SecretResolver;
        const localHost: DeviceHost.DeviceHost["Service"] = {
          id: LOCAL_DEVICE_HOST_ID,
          label: "Local fixture",
          summary: Effect.succeed({
            id: LOCAL_DEVICE_HOST_ID,
            label: "Local fixture",
            kind: "local",
            platforms: [],
            hubInstalled: false,
            agentDeviceInstalled: false,
          }),
          platformAvailability: (platform) => Effect.succeed({ platform, available: false }),
          current: Effect.succeed(null),
          ensureReady: () => Effect.die("Unexpected device startup"),
          ensureAgentReady: () => Effect.die("Unexpected agent startup"),
          stop: Effect.void,
          stopAgent: Effect.void,
        };
        const installDir = path.join(baseDir, "tools", "agent-device", AGENT_DEVICE_VERSION);
        const entryDir = path.join(installDir, "node_modules", "agent-device", "bin");
        yield* fs.makeDirectory(entryDir, { recursive: true });
        yield* fs.writeFileString(path.join(entryDir, "agent-device.mjs"), "");
        yield* fs.writeFileString(path.join(installDir, ".install-complete"), AGENT_DEVICE_VERSION);
        yield* fs.writeFileString(settingsPath, JSON.stringify(grants));
        const poolRequests: string[] = [];
        const deviceService = yield* DeviceService.make.pipe(
          Effect.provideService(DeviceHost.DeviceHost, localHost),
          Effect.provideService(ProcessRunner.ProcessRunner, {
            run: () => Effect.die("Unexpected helper execution"),
          }),
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.sync(() => {
                assert.equal(request.method, "GET");
                assert.equal(request.headers.authorization, `Bearer ${fixtureSecret}`);
                const url = new URL(request.url);
                assert.equal(url.origin, "https://pool.example.test");
                poolRequests.push(url.pathname);
                switch (url.pathname) {
                  case "/v1/catalog":
                    return HttpClientResponse.fromWeb(request, Response.json({ platforms: [] }));
                  case "/v1/status":
                    return HttpClientResponse.fromWeb(
                      request,
                      Response.json({
                        devices: [
                          {
                            spec: { platform: "ios", model: "Fixture phone", osVersion: "27.0" },
                            state: "ready",
                            physical: true,
                          },
                        ],
                      }),
                    );
                  default:
                    throw new Error(`Unexpected fixture request: ${url.pathname}`);
                }
              }),
            ),
          ),
          Effect.provide(NetService.layer),
        );
        const scopes = [
          AuthEnvironmentMaintainScope,
          AuthFilesystemReadScope,
          AuthProvidersManageScope,
          AuthSettingsWriteScope,
        ] as const;
        const hostIds = deviceService.list.pipe(
          Effect.map(({ hosts }) => hosts.map(({ id }) => id)),
        );
        const awaitPool = (present: boolean) =>
          DeviceService.stateStream(deviceService).pipe(
            Stream.filter(({ hosts }) => hosts.some(({ id }) => id === "fixture-pool") === present),
            Stream.runHead,
          );

        yield* plugins.install({ source: "local", directory: source }, scopes);
        assert.deepEqual(yield* hostIds, [LOCAL_DEVICE_HOST_ID]);
        assert.deepEqual(yield* secretResolver.read([reference]), [undefined]);

        assert.include(
          yield* plugins
            .setEnabled(
              { id: manifest.id, enabled: true },
              scopes.filter((scope) => scope !== AuthSettingsWriteScope),
            )
            .pipe(Effect.flip),
          { requiredPermission: AuthSettingsWriteScope },
        );
        yield* plugins.setEnabled({ id: manifest.id, enabled: true }, scopes);
        yield* awaitPool(true);
        const discovered = yield* deviceService.list;
        assert.deepEqual(
          discovered.hosts.map(({ id }) => id),
          [LOCAL_DEVICE_HOST_ID, "fixture-pool"],
        );
        assert.deepEqual(
          discovered.devices.map(({ hostId, name }) => [hostId, name]),
          [["fixture-pool", "Fixture phone"]],
        );
        assert.include(poolRequests, "/v1/catalog");
        assert.include(poolRequests, "/v1/status");
        assert.deepEqual(yield* secretResolver.read([reference]), [fixtureSecret]);
        assert.equal(yield* secretResolver.label(reference.provider), "Fixture vault");
        const publicSettings = Settings.redactServerSettingsForClient(yield* settings.getSettings, {
          secretReferences: true,
        });
        assert.notProperty(publicSettings, "pluginDeviceHosts");
        assert.notProperty(publicSettings, "pluginSecretProviders");

        yield* plugins.setEnabled({ id: manifest.id, enabled: false }, scopes);
        yield* awaitPool(false);
        assert.deepEqual(yield* hostIds, [LOCAL_DEVICE_HOST_ID]);
        assert.deepEqual(yield* secretResolver.read([reference]), [undefined]);

        yield* plugins.setEnabled({ id: manifest.id, enabled: true }, scopes);
        yield* awaitPool(true);
        yield* fs.writeFileString(
          settingsPath,
          JSON.stringify({
            ...grants,
            pluginDeviceHosts: [],
            pluginSecretProviders: [],
          }),
        );
        yield* settings.updateSettings({});
        yield* awaitPool(false);
        assert.deepEqual(yield* secretResolver.read([reference]), [undefined]);
        assert.deepEqual(yield* hostIds, [LOCAL_DEVICE_HOST_ID]);

        yield* fs.writeFileString(settingsPath, JSON.stringify(grants));
        yield* settings.updateSettings({});
        yield* awaitPool(true);
        yield* plugins.remove({ id: manifest.id }, scopes);
        yield* awaitPool(false);
        assert.deepEqual(yield* secretResolver.read([reference]), [undefined]);
      }).pipe(Effect.provide(Secrets.layer.pipe(Layer.provideMerge(layerSettings))));
    }).pipe(
      Effect.scoped,
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make((command) => {
          assert.equal(command._tag, "StandardCommand");
          if (command._tag === "StandardCommand") {
            assert.equal(command.command, "op");
            assert.deepEqual(command.args, [
              "--cache=false",
              "read",
              "--account=fixture-account",
              "--no-newline",
              reference.reference,
            ]);
          }
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(123),
              stdout: Stream.make(new TextEncoder().encode(fixtureSecret)),
              stderr: Stream.empty,
              all: Stream.empty,
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            }),
          );
        }),
      ),
      Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
    ),
);
