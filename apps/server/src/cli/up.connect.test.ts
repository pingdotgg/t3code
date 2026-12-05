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
import { FetchHttpClient } from "effect/http";
import { vi } from "vite-plus/test";

import packageJson from "../../package.json" with { type: "json" };
import * as BootService from "../cloud/bootService.ts";
import { CLOUD_ENDPOINT_RUNTIME_CONFIG, CLOUD_LINKED_USER_ID } from "../cloud/config.ts";
import { upCommand } from "./up.ts";

// T3 Connect's flows run only in builds with its public config, and they call
// the relay; this file swaps in the link and unlink steps.
const events = vi.hoisted((): Array<string> => []);
// The CLI link marker, kept in memory instead of the secret store.
const link = vi.hoisted(() => ({
  desired: false,
  mode: "managed" as "managed" | "publish_only",
}));
vi.mock("../cloud/CliState.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../cloud/CliState.ts")>()),
  readCliDesiredCloudLink: Effect.sync(() => link.desired),
  readCliDesiredLinkMode: Effect.sync(() => link.mode),
  setCliDesiredCloudLink: (desired: boolean, mode: "managed" | "publish_only" = "managed") =>
    Effect.sync(() => {
      link.desired = desired;
      link.mode = mode;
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
      // The publish-only link comes back, with its activity publishing.
      {
        label: "a publish-only link",
        prior: "publish_only" as const,
        events: ["link", "restart", "restart"],
      },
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
            ? { desired: false, mode: "managed" }
            : { desired: true, mode: input.prior },
        );
        expect(yield* fs.readFileString(`${baseDir}/service.env`)).toBe("T3CODE_LAN=false\n");
      }),
    );

    it.effect("--connect signs in to nothing for another home's service", () =>
      Effect.gen(function* () {
        events.length = 0;
        link.desired = false;
        link.mode = "managed";
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-connect-test-" });
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: true,
                current: false,
                otherBaseDir: "/srv/t3",
                unitPath: "/home/me/.config/systemd/user/t3code.service",
                logPath: "/home/me/.t3/userdata/logs/boot-service.log",
              }),
              withStopped: (operation) => operation,
              restart: Effect.sync(() => events.push("restart")).pipe(
                Effect.as("skipped" as const),
              ),
              install: () => Effect.die("another home's service is not reinstalled"),
              uninstall: Effect.succeed(false),
            }),
          ),
        );

        const error = yield* Command.runWith(upCommand, { version: packageJson.version })([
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
          Effect.flip,
        );

        expect(error).toMatchObject({ _tag: "BootServiceOtherBaseDirError" });
        expect(events).toEqual([]);
        expect(link).toEqual({ desired: false, mode: "managed" });
      }),
    );
    it.effect.each([
      // Recovers with its relay credential, whatever account the CLI is signed in to.
      { label: "an app-created link proceeds", cliDesired: false, conflict: false },
      { label: "a CLI link names the account conflict", cliDesired: true, conflict: true },
    ])("--connect with a CLI token for another account: $label", (input) =>
      Effect.gen(function* () {
        events.length = 0;
        link.desired = input.cliDesired;
        link.mode = "managed";
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-up-connect-test-" });
        yield* fs.writeFileString(`${baseDir}/service.env`, "T3CODE_LAN=false\n");
        const secretsDir = `${baseDir}/userdata/secrets`;
        yield* fs.makeDirectory(secretsDir, { recursive: true });
        yield* fs.writeFileString(`${secretsDir}/${CLOUD_LINKED_USER_ID}.bin`, "user_a");
        yield* fs.writeFileString(`${secretsDir}/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`, "{}");
        yield* fs.writeFileString(
          `${secretsDir}/cloud-cli-oauth-token.bin`,
          JSON.stringify({
            accessToken: "access-b",
            refreshToken: "refresh-b",
            expiresAtEpochMs: 4_102_444_800_000,
          }),
        );
        const encodeJwtPart = (value: unknown) =>
          Buffer.from(JSON.stringify(value)).toString("base64url");
        const requests: Array<string> = [];
        const fetch: typeof globalThis.fetch = Object.assign(
          (input: Parameters<typeof globalThis.fetch>[0]) => {
            requests.push(String(input));
            return Promise.resolve(
              Response.json({
                challenge: [encodeJwtPart({}), encodeJwtPart({ sub: "user_b" }), "c2ln"].join("."),
                expiresAt: "2099-01-01T00:00:00.000Z",
              }),
            );
          },
          { preconnect: () => {} },
        );
        vi.spyOn(BootService, "layer").mockReturnValue(
          Layer.succeed(
            BootService.BootService,
            BootService.BootService.of({
              status: Effect.succeed({
                supported: true,
                installed: true,
                current: true,
                unitPath: "/home/me/.config/systemd/user/t3code.service",
                logPath: "/home/me/.t3/userdata/logs/boot-service.log",
              }),
              withStopped: (operation) => operation,
              restart: Effect.sync(() => events.push("restart")).pipe(
                Effect.as("skipped" as const),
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
          Effect.provideService(FetchHttpClient.Fetch, fetch),
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { T3CODE_RELAY_URL: "https://relay.example.test" } }),
              ),
              Layer.fresh(TestConsole.layer),
            ),
          ),
          Effect.exit,
        );

        if (input.conflict) {
          expect(exit).toMatchObject({
            _tag: "Failure",
            cause: { reasons: [{ error: { _tag: "CloudCliAccountMismatchError" } }] },
          });
        } else {
          expect(exit._tag).toBe("Success");
          expect(requests).toEqual([]);
        }
        expect(events).not.toContain("link");
      }),
    );
  },
);
