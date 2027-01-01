import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../../background/HostPowerMonitor.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import * as ModelManifest from "../ModelManifest.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";

const dependencies = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-antigravity-runtime-health-",
}).pipe(
  Layer.provideMerge(
    BackgroundPolicy.layer.pipe(
      Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(dependencies),
);
const windowsHost = HostProcess.Platform.defaultValue() === "win32";
const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

const makeHarness = Effect.fn("AntigravityRuntimeHealthTest.makeHarness")(function* (
  source: "path" | "override",
  symlink: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const node = yield* HostProcess.ExecutablePath;
  const environment = yield* HostProcess.Environment;
  const agent = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-executable-" });
  const executable = path.join(root, "agy");
  const target = path.join(root, "runtime");
  const versionFile = path.join(root, "version");
  const writeRuntime = (file: string, version: string) =>
    fs
      .writeFileString(
        file,
        [
          "#!/bin/sh",
          ...(source === "path"
            ? [
                `if [ "$1" = "--version" ]; then printf '%s\\n' ${version === "variable" ? `"$(cat ${shellQuote(versionFile)})"` : shellQuote(version)}; exit 0; fi`,
                'if [ "$1" = "acp" ] && [ "$2" = "--help" ]; then exit 0; fi',
              ]
            : []),
          `export T3_ACP_AGENT_VERSION=${version === "variable" ? `$(cat ${shellQuote(versionFile)})` : shellQuote(version)}`,
          `exec ${shellQuote(node)} ${shellQuote(agent)} "$@"`,
          "",
        ].join("\n"),
      )
      .pipe(Effect.andThen(fs.chmod(file, 0o755)));
  const initialTarget = symlink ? path.join(root, "original-runtime") : executable;
  yield* writeRuntime(initialTarget, "variable");
  yield* fs.writeFileString(versionFile, "1.5.12");
  if (symlink) yield* fs.symlink(initialTarget, executable);

  const installation = yield* AntigravityInstallation.makeAntigravityInstallation({
    baseDir: root,
    releaseAsset: null,
    updateChecksEnabled: Effect.succeed(false),
  });
  const instance = yield* AntigravityDriver.create({
    instanceId: ProviderInstanceId.make(path.basename(root)),
    displayName: "Antigravity",
    enabled: true,
    config: {
      ...AntigravityDriver.defaultConfig(),
      ...(source === "override" ? { binaryPath: executable } : {}),
    },
    environment: [
      { name: "PATH", value: `${root}:${environment.PATH ?? ""}`, sensitive: false },
      { name: "T3_ACP_ANTIGRAVITY", value: "1", sensitive: false },
    ],
  }).pipe(Effect.provideService(AntigravityInstallation.AntigravityInstallation, installation));
  if (!instance.refreshModels) return yield* Effect.die("Antigravity model refresh is missing");
  return {
    fs,
    root,
    executable,
    target,
    versionFile,
    writeRuntime,
    instance,
    refresh: instance.refreshModels,
    check: instance.snapshot.refresh,
  };
});

it.layer(layerTest)("external Antigravity runtime health", (it) => {
  for (const upgrade of [
    "in-place upgrade",
    "symlink retarget",
    "compatible handshake",
    "handshake without a version",
  ] as const) {
    const expectedStatus = upgrade === "handshake without a version" ? "error" : "ready";
    it.effect.skipIf(windowsHost)(
      `reports ${expectedStatus} for unversioned override after ${upgrade}`,
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness("override", upgrade === "symlink retarget");
          yield* h.refresh();
          yield* h.fs.writeFileString(h.versionFile, "1.5.0");
          const refused = yield* h.refresh().pipe(Effect.flip);
          expect(yield* h.check).toMatchObject({
            status: "error",
            version: "1.5.0",
            message: refused.detail,
          });
          if (upgrade === "in-place upgrade") {
            yield* h.writeRuntime(h.executable, "1.5.12");
          } else if (upgrade === "symlink retarget") {
            yield* h.writeRuntime(h.target, "variable");
            yield* h.fs.remove(h.executable);
            yield* h.fs.symlink(h.target, h.executable);
            yield* h.fs.writeFileString(h.versionFile, "1.5.12");
          } else {
            yield* h.fs.writeFileString(
              h.versionFile,
              upgrade === "compatible handshake" ? "1.5.12" : "",
            );
            yield* h.refresh();
          }
          const snapshot = yield* h.check;
          expect(snapshot.status).toBe(expectedStatus);
          if (upgrade === "in-place upgrade" || upgrade === "symlink retarget") {
            expect(snapshot.version).toBeNull();
          }
          if (upgrade === "handshake without a version") {
            expect(snapshot).toMatchObject({ version: "1.5.0", message: refused.detail });
          }
        }),
    );
  }

  it.effect.skipIf(windowsHost)(
    "reports error for an incompatible PATH agy and recovers after an in-place upgrade",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness("path", false);
        yield* h.refresh();
        expect(yield* h.check).toMatchObject({ status: "ready", version: "1.5.12" });
        yield* h.writeRuntime(h.executable, "1.5.0");
        expect(yield* h.check).toMatchObject({ status: "error", version: "1.5.0" });
        yield* h.writeRuntime(h.executable, "1.5.12");
        expect(yield* h.check).toMatchObject({ status: "ready", version: "1.5.12" });
      }),
  );

  for (const scenario of ["app replaced on disk", "helper failure"] as const) {
    it.effect.skipIf(windowsHost)(
      `marks Antigravity unavailable on refresh while preserving sign-in and models after ${scenario}`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const realNode = yield* HostProcess.ExecutablePath;
          const appRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-app-" });
          const appExecutable = path.join(appRoot, "T3 Code.app", "Contents", "MacOS", "T3 Code");
          const flagFile = path.join(appRoot, "break-helper");
          yield* fs.makeDirectory(path.dirname(appExecutable), { recursive: true });
          yield* fs.writeFileString(
            path.join(appRoot, "T3 Code.app", "Contents", "Info.plist"),
            "<plist>v1</plist>",
          );
          const writeAppExecutable = (body: string) =>
            fs
              .writeFileString(appExecutable, body)
              .pipe(Effect.andThen(fs.chmod(appExecutable, 0o755)));
          yield* writeAppExecutable(
            [
              "#!/bin/sh",
              `if [ -f ${shellQuote(flagFile)} ]; then exit 1; fi`,
              `exec ${shellQuote(realNode)} "$@"`,
              "",
            ].join("\n"),
          );

          yield* Effect.gen(function* () {
            const h = yield* makeHarness("path", false);
            yield* h.refresh();
            const before = yield* h.check;
            expect(before).toMatchObject({
              status: "ready",
              installed: true,
              auth: { status: "authenticated" },
            });
            expect(before.models.length).toBeGreaterThan(0);

            if (scenario === "app replaced on disk") {
              yield* fs.remove(appExecutable);
              yield* writeAppExecutable("#!/bin/sh\nexit 1\n");
            } else {
              yield* fs.writeFileString(flagFile, "1");
            }

            const expectedMessage =
              scenario === "app replaced on disk"
                ? "Antigravity browser suppression could not be verified because the T3 Code app changed on disk. Restart T3 Code and retry."
                : "Antigravity browser suppression could not be verified.";

            const probed = yield* h.check;
            expect(probed).toMatchObject({
              status: "error",
              installed: true,
              auth: { status: "authenticated" },
              models: before.models,
              message: expectedMessage,
            });

            const refreshFailure = yield* h.refresh().pipe(Effect.flip);
            expect(refreshFailure.detail).toBe(expectedMessage);

            const after = yield* h.check;
            expect(after).toMatchObject({
              status: "error",
              installed: true,
              auth: { status: "authenticated" },
              models: before.models,
              message: expectedMessage,
            });

            const openFailure = yield* h.instance.orchestrationAdapter
              .openSession({
                threadId: ThreadId.make("thread-antigravity-helper-broken"),
                providerSessionId: ProviderSessionId.make(
                  "provider-session-antigravity-helper-broken",
                ),
                modelSelection: {
                  instanceId: h.instance.instanceId,
                  model: before.models[0]!.slug,
                },
                runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
                  runtimeMode: "full-access",
                  interactionMode: "default",
                  cwd: h.root,
                }),
              })
              .pipe(Effect.scoped, Effect.flip);
            expect(knownProviderFailureMessage(openFailure)).toBe(expectedMessage);
          }).pipe(
            Effect.provideService(HostProcess.ExecutablePath, appExecutable),
            Effect.provideService(HostProcess.IsExecutable, false),
          );
        }),
    );
  }
});
