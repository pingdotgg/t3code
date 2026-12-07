import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
} from "../cloud/config.ts";
import * as CliService from "./service.ts";
import { connectCommand, upCommand } from "./up.ts";

// T3 Connect's flows run only in builds with its public config, and they call
// the relay; this file swaps in the link and unlink steps.
const events = vi.hoisted((): Array<string> => []);
// The CLI link marker, kept in memory instead of the secret store.
const link = vi.hoisted(() => ({
  desired: false,
  mode: "managed" as "managed" | "publish_only",
  replaceRevoked: false,
}));
vi.mock("../cloud/CliState.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cloud/CliState.ts")>()),
  readCliDesiredCloudLink: Effect.sync(() => link.desired),
  readCliDesiredLinkMode: Effect.sync(() => link.mode),
  readCliReplaceRevokedLink: Effect.sync(() => link.replaceRevoked),
  setCliReplaceRevokedLink: (replace: boolean) =>
    Effect.sync(() => {
      link.replaceRevoked = replace;
    }),
  setCliDesiredCloudLink: (desired: boolean, mode: "managed" | "publish_only" = "managed") =>
    Effect.sync(() => {
      link.desired = desired;
      link.mode = mode;
      if (!desired) link.replaceRevoked = false;
    }),
}));
vi.mock("../cloud/publicConfig.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cloud/publicConfig.ts")>()),
  hasCloudPublicConfig: true,
}));
vi.mock("./connect.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./connect.ts")>();
  return {
    ...actual,
    linkEnvironmentForConnect: () =>
      Effect.sync(() => {
        events.push("link");
        link.desired = true;
        link.mode = "managed";
        return { identity: "me@example.com" } as const;
      }),
    disconnectCloud: () =>
      Effect.sync(() => {
        events.push("unlink");
        link.desired = false;
        return { status: "succeeded" } as const;
      }),
  };
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 up with T3 Connect",
  (it) => {
    it.effect.each([
      { label: "no link", prior: null, events: ["link", "restart", "unlink", "restart"] },
    ])("a failed restart after --connect undoes it, then restarts: $label before", (input) =>
      Effect.gen(function* () {
        events.length = 0;
        link.desired = input.prior !== null;
        link.mode = input.prior ?? "managed";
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
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed(status),
              withStopped: (operation) => operation,
              restart: Effect.sync(() => events.push("restart")).pipe(
                Effect.andThen(
                  Effect.fail(new BootService.BootServiceCommandError({ step: "restart" })),
                ),
              ),
              install: () => Effect.die("an installed, current service is not reinstalled"),
              uninstall: Effect.succeed(false),
            }),
          ),
        );

        const exit = yield* Command.runWith(upCommand, { version: packageJson.version })([
          "--base-dir",
          baseDir,
          "--connect",
        ]).pipe(
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
          Effect.exit,
        );

        expect(exit._tag).toBe("Failure");
        // Any unlink comes before the restart on the old settings.
        expect(events).toEqual(input.events);
        expect(link).toEqual(
          input.prior === null
            ? { desired: false, mode: "managed", replaceRevoked: false }
            : { desired: true, mode: input.prior, replaceRevoked: false },
        );
        expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe("T3CODE_LAN=false\n");
      }),
    );

    it.effect(
      "t3 connect records replacement intent when starting a stopped service with an existing link",
      () =>
        Effect.gen(function* () {
          events.length = 0;
          link.desired = true;
          link.mode = "managed";
          link.replaceRevoked = false;
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-stopped-test-" });
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
            "old-cred",
          );
          yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: true,
                  current: true,
                  problems: ["service-stopped"],
                  unitPath: "/home/me/.config/systemd/user/t3code.service",
                  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                }),
                withStopped: (operation) => operation,
                restart: Effect.sync(() => {
                  events.push("restart");
                  return "restarted" as const;
                }),
                install: () => Effect.die("an installed, current service is not reinstalled"),
                uninstall: Effect.succeed(false),
              }),
            ),
          );

          yield* Command.runWith(connectCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
          );

          expect(events).toEqual(["restart"]);
          expect(link.replaceRevoked).toBe(true);
        }),
    );

    it.effect(
      "t3 connect rolls back replacement intent when service setup fails on a stopped CLI-linked service",
      () =>
        Effect.gen(function* () {
          events.length = 0;
          link.desired = true;
          link.mode = "managed";
          link.replaceRevoked = false;
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-connect-rollback-replace-test-",
          });
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
            "old-cred",
          );
          yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: true,
                  current: false,
                  problems: ["service-stopped"],
                  unitPath: "/home/me/.config/systemd/user/t3code.service",
                  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                }),
                withStopped: (operation) => operation,
                restart: Effect.die("restart should not run when install fails"),
                install: () =>
                  Effect.fail(
                    new BootService.BootServicePrerequisiteError({
                      problem: "user-manager-unavailable",
                    }),
                  ),
                uninstall: Effect.succeed(false),
              }),
            ),
          );

          yield* Command.runWith(connectCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
          );

          expect(events).toEqual([]);
          expect(link.replaceRevoked).toBe(false);
        }),
    );

    it.effect(
      "t3 connect refuses a stopped app-linked service when managed policy disables Connect before OAuth",
      () =>
        Effect.gen(function* () {
          events.length = 0;
          link.desired = false;
          link.mode = "managed";
          link.replaceRevoked = false;
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-connect-policy-stopped-test-",
          });
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`,
            "{}",
          );
          const policyPath = `${baseDir}/policy.json`;
          yield* fs.writeFileString(
            policyPath,
            JSON.stringify({
              schemaVersion: 1,
              organization: "Acme Corp",
              limits: { connect: false },
            }),
          );
          yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: true,
                  current: true,
                  problems: ["service-stopped"],
                  unitPath: "/home/me/.config/systemd/user/t3code.service",
                  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                }),
                withStopped: (operation) => operation,
                restart: Effect.die("restart should not run when policy disables connect"),
                install: () => Effect.die("install should not run"),
                uninstall: Effect.succeed(false),
              }),
            ),
          );

          const exit = yield* Command.runWith(connectCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({ env: { T3CODE_DEV_MANAGED_POLICY_PATH: policyPath } }),
                ),
                Layer.fresh(TestConsole.layer),
              ),
            ),
            Effect.exit,
          );

          expect(exit._tag).toBe("Failure");
          expect(events).toEqual([]);
          expect(link.desired).toBe(false);
          expect(link.replaceRevoked).toBe(false);
        }),
    );

    it.effect(
      "t3 up --connect --lan rolls back replacement intent when writing service.env fails",
      () =>
        Effect.gen(function* () {
          events.length = 0;
          link.desired = true;
          link.mode = "managed";
          link.replaceRevoked = false;
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-connect-env-write-fail-test-",
          });
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
            "old-cred",
          );
          yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
          let writeAttempts = 0;
          const writeSpy = vi.spyOn(CliService, "writeServiceEnv").mockImplementation(() => {
            writeAttempts += 1;
            return Effect.fail(new Error("read-only service.env") as never);
          });
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: true,
                  current: true,
                  problems: ["service-stopped"],
                  unitPath: "/home/me/.config/systemd/user/t3code.service",
                  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                }),
                withStopped: (operation) => operation,
                restart: Effect.die("restart should not run when service.env write fails"),
                install: () => Effect.die("install should not run"),
                uninstall: Effect.succeed(false),
              }),
            ),
          );

          const exit = yield* Command.runWith(upCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
            "--connect",
            "--lan",
          ]).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
            Effect.ensuring(Effect.sync(() => writeSpy.mockRestore())),
            Effect.exit,
          );

          expect(exit._tag).toBe("Failure");
          expect(writeAttempts).toBe(1);
          expect(link.replaceRevoked).toBe(false);
        }),
    );

    it.effect(
      "t3 up --connect preserves an existing link with an unconfirmed revocation mark when writing service.env fails",
      () =>
        Effect.gen(function* () {
          events.length = 0;
          link.desired = false;
          link.mode = "managed";
          link.replaceRevoked = false;
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-connect-unconfirmed-rollback-test-",
          });
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${CLOUD_LINKED_USER_ID}.bin`,
            "user-owner",
          );
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
            "old-cred",
          );
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`,
            "{}",
          );
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${CLOUD_LINK_REVOKED}.bin`,
            "true",
          );
          yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
          const writeSpy = vi
            .spyOn(CliService, "writeServiceEnv")
            .mockImplementation(() => Effect.fail(new Error("read-only service.env") as never));
          vi.spyOn(BootService, "layer").mockReturnValue(
            Layer.succeed(
              BootService.BootService,
              BootService.BootService.of({
                status: Effect.succeed({
                  supported: true,
                  installed: true,
                  current: true,
                  problems: ["service-stopped"],
                  unitPath: "/home/me/.config/systemd/user/t3code.service",
                  logPath: "/home/me/.t3/userdata/logs/boot-service.log",
                }),
                withStopped: (operation) => operation,
                restart: Effect.die("restart should not run when service.env write fails"),
                install: () => Effect.die("install should not run"),
                uninstall: Effect.succeed(false),
              }),
            ),
          );

          const exit = yield* Command.runWith(upCommand, { version: packageJson.version })([
            "--base-dir",
            baseDir,
            "--connect",
          ]).pipe(
            Effect.provideService(HostProcess.Environment, {}),
            Effect.provide(
              Layer.mergeAll(
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
            Effect.ensuring(Effect.sync(() => writeSpy.mockRestore())),
            Effect.exit,
          );

          expect(exit._tag).toBe("Failure");
          // Must restore CLI intent without calling disconnectCloud on the existing stored link.
          expect(events).toEqual(["link"]);
          expect(link.desired).toBe(false);
          expect(link.replaceRevoked).toBe(false);
          expect(
            yield* fs.readFileString(`${baseDir}/userdata/secrets/${CLOUD_LINKED_USER_ID}.bin`),
          ).toBe("user-owner");
        }),
    );
  },
);
