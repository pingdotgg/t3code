import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as NetService from "@t2code/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";
import * as Command from "effect/cli/Command";

import packageJson from "../../package.json" with { type: "json" };
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BootService from "../cloud/bootService.ts";
import * as CliState from "../cloud/CliState.ts";
import * as ServerConfig from "../config.ts";
import { resolveCliAuthConfig } from "./config.ts";
import { UpConnectHooks, upCommand } from "./up.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t2 up with T2 Connect",
  (it) => {
    it.effect("a failed restart after --connect undoes it, then restarts", () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-up-connect-test-" });
        yield* fs.writeFileString(`${baseDir}/service.env`, "T2CODE_LAN=false\n");
        const status = {
          supported: true,
          installed: true,
          current: true,
          unitPath: "/home/me/.config/systemd/user/t2code.service",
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
          Effect.provideService(BootService.BootService, bootService),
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
        expect(events).toEqual(["link", "restart", "unlink", "restart"]);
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
        expect(persistedLink).toEqual({ desired: false, mode: "managed" });
        expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe("T2CODE_LAN=false\n");
      }),
    );

    it.effect("--connect signs in to nothing for another home's service", () =>
      Effect.gen(function* () {
        const events: Array<string> = [];
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2-up-connect-test-" });
        const bootService = BootService.BootService.of({
          status: Effect.succeed({
            supported: true,
            installed: true,
            current: false,
            otherBaseDir: "/srv/t3",
            unitPath: "/home/me/.config/systemd/user/t2code.service",
            logPath: "/home/me/.t3/userdata/logs/boot-service.log",
          }),
          withStopped: (operation) => operation,
          restart: Effect.sync(() => events.push("restart")).pipe(Effect.as("skipped" as const)),
          install: () => Effect.die("another home's service is not reinstalled"),
          uninstall: Effect.succeed(false),
        });

        const error = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--connect",
        ]).pipe(
          Effect.provideService(BootService.BootService, bootService),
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
          Effect.flip,
        );

        expect(error).toMatchObject({ _tag: "BootServiceOtherBaseDirError" });
        expect(events).toEqual([]);
        // Nothing was linked or persisted for the other home's service.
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
        expect(persistedLink).toEqual({ desired: false, mode: "managed" });
      }),
    );
  },
);
