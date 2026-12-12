import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  type DesktopSshEnvironmentEnsureOptions,
  type DesktopSshEnvironmentTarget,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as SshTunnel from "@t3tools/ssh/tunnel";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { ChildProcessSpawner } from "effect/process";
import { HttpClient } from "effect/http";

import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopSshEnvironment from "./DesktopSshEnvironment.ts";
import * as DesktopSshPasswordPrompts from "./DesktopSshPasswordPrompts.ts";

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
      Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, {
        onSimpleEvent: () => Effect.void,
      }),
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
