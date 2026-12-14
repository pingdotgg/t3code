import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BootService from "../cloud/bootService.ts";
import * as CliState from "../cloud/CliState.ts";
import * as ServerConfig from "../config.ts";
import { resolveCliAuthConfig } from "./config.ts";
import * as CliService from "./service.ts";
import { UpConnectHooks, upCommand } from "./up.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 up with T3 Connect",
  (it) => {
    it.effect.each([
      { label: "no link", prior: null, events: ["link", "restart", "unlink", "restart"] },
    ])("a failed restart after --connect undoes it, then restarts: $label before", (input) =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-connect-test-" });
        yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
        const status = {
          supported: true,
          installed: true,
          current: true,
          unitPath: "/home/me/.config/systemd/user/t3code.service",
          logPath: "/home/me/.t3/userdata/logs/boot-service.log",
        };
        const bootService = BootService.BootService.of({
          status: Effect.succeed(status),
          withStopped: (operation) => operation,
          restart: Effect.sync(() => events.push("restart")).pipe(
            Effect.andThen(
              Effect.fail(new BootService.BootServiceCommandError({ step: "restart" })),
            ),
          ),
          install: () => Effect.die("an installed, current service is not reinstalled"),
          uninstall: Effect.succeed(false),
        });

        const exit = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--connect",
        ]).pipe(
          Effect.provideService(CliService.BootServiceOverride, Option.some(bootService)),
          Effect.provideService(UpConnectHooks, {
            hasCloudPublicConfig: true,
            linkEnvironmentForConnect: () =>
              CliState.setCliDesiredCloudLink(true, "managed").pipe(
                Effect.tap(() => Effect.sync(() => events.push("link"))),
                Effect.as({ identity: "me@example.com" } as const),
              ),
            disconnectCloud: () =>
              CliState.setCliDesiredCloudLink(false).pipe(
                Effect.tap(() => Effect.sync(() => events.push("unlink"))),
                Effect.as({ status: "succeeded" } as const),
              ),
          }),
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
              FetchHttpClient.layer,
            ),
          ),
          Effect.exit,
        );

        expect(exit._tag).toBe("Failure");
        // Any unlink comes before the restart on the old settings.
        expect(events).toEqual(input.events);
        const config = yield* resolveCliAuthConfig(
          { baseDir: Option.some(baseDir) },
          Option.none(),
        ).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
        const persistedLink = yield* Effect.all({
          desired: CliState.readCliDesiredCloudLink,
          mode: CliState.readCliDesiredLinkMode,
        }).pipe(
          Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
        );
        expect(persistedLink).toEqual(
          input.prior === null
            ? { desired: false, mode: "managed" }
            : { desired: true, mode: input.prior },
        );
        expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe("T3CODE_LAN=false\n");
      }),
    );
  },
);
