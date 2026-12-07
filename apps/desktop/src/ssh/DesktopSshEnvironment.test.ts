import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  type DesktopSshEnvironmentEnsureOptions,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import { CLI_RELEASE_BASE_URL_ENV } from "@t3tools/shared/cliRelease";
import * as NetService from "@t3tools/shared/Net";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import { HttpClient } from "effect/http";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopSshEnvironment from "./DesktopSshEnvironment.ts";
import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";

const { resolveDesktopSshCliRunner } = DesktopSshEnvironment;

const packagedEnvironment = DesktopEnvironment.DesktopEnvironment.pipe(
  Effect.provide(
    DesktopEnvironment.layer({
      dirname: "/Applications/RuCode.app/Contents/Resources/app.asar/dist-electron",
      homeDirectory: "/Users/alice",
      platform: "darwin",
      processArch: "arm64",
      appVersion: "0.0.22",
      appPath: "/Applications/RuCode.app/Contents/Resources/app.asar",
      isPackaged: true,
      resourcesPath: "/Applications/RuCode.app/Contents/Resources",
      runningUnderArm64Translation: false,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest({})),
      ),
    ),
  ),
);

describe("resolveDesktopSshCliRunner", () => {
  it.effect("downloads the remote runner from the release mirror", () =>
    Effect.gen(function* () {
      const environment = yield* packagedEnvironment;

      const runner = resolveDesktopSshCliRunner(environment, {
        [CLI_RELEASE_BASE_URL_ENV]: "https://mirror.example.com/t3code",
      });

      assert.deepStrictEqual(runner, {
        archiveVersion: "0.0.22",
        releaseBaseUrl: "https://mirror.example.com/t3code",
      });
    }),
  );
});

describe("DesktopSshEnvironment.ensureEnvironment", () => {
  it.effect("hands the expected environment id to the tunnel manager", () => {
    const target: DesktopSshEnvironmentTarget = {
      alias: "devbox",
      hostname: "devbox.internal",
      username: null,
      port: null,
    };
    const received: Array<DesktopSshEnvironmentEnsureOptions | undefined> = [];
    const layer = Layer.mergeAll(
      NodeServices.layer,
      NodeCrypto.layer,
      Layer.mock(ChildProcessSpawner.ChildProcessSpawner, {}),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make(() => Effect.never),
      ),
      Layer.mock(NetService.NetService, {}),
      Layer.mock(DesktopSshPasswordPrompts.DesktopSshPasswordPrompts, {}),
      Layer.mock(SshTunnel.SshEnvironmentManager, {
        ensureEnvironment: (_target, options) =>
          Effect.sync(() => {
            received.push(options);
            return {
              target,
              httpBaseUrl: "http://127.0.0.1:41773/",
              wsBaseUrl: "ws://127.0.0.1:41773/",
              pairingToken: null,
            };
          }),
      }),
    );
    return Effect.gen(function* () {
      const ssh = yield* DesktopSshEnvironment.make;
      yield* ssh.ensureEnvironment(target, {
        expectedEnvironmentId: EnvironmentId.make("environment-of-this-home"),
      });
      assert.deepEqual(received, [
        { expectedEnvironmentId: EnvironmentId.make("environment-of-this-home") },
      ]);
    }).pipe(Effect.provide(layer));
  });
});
