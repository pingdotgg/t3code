import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

describe("resolveOpenCodeServerPassword", () => {
  it("uses the settings password when local settings and environment differ", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        {
          external: false,
          serverPassword: "settings-password",
          environment: { OPENCODE_SERVER_PASSWORD: "environment-password" },
        },
        {},
      ),
    ).toBe("settings-password");
  });

  it("does not send an inherited local password to an external server", () => {
    expect(
      OpenCodeRuntime.resolveOpenCodeServerPassword(
        { external: true, environment: { OPENCODE_SERVER_PASSWORD: "local-secret" } },
        { OPENCODE_SERVER_PASSWORD: "inherited-secret" },
      ),
    ).toBeUndefined();
  });
});

describe("startOpenCodeServerProcess", () => {
  it.effect("gives a server started without a configured password a generated one", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-password-" });
      const binaryPath = path.join(tempDir, "opencode");
      const receivedPath = path.join(tempDir, "received");
      yield* fs.writeFileString(
        binaryPath,
        [
          "#!/bin/sh",
          `printf %s "$OPENCODE_SERVER_PASSWORD" > "${receivedPath}"`,
          'echo "opencode server listening on http://127.0.0.1:4096"',
          "",
        ].join("\n"),
      );
      yield* fs.chmod(binaryPath, 0o755);

      const server = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
        Effect.flatMap((runtime) =>
          runtime.startOpenCodeServerProcess({
            binaryPath,
            directory: tempDir,
            port: 4096,
            environment: { PATH: process.env.PATH, OPENCODE_SERVER_PASSWORD: "" },
            verify: () => Effect.succeed("1.0.0"),
          }),
        ),
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(
              Layer.succeed(
                OpenCodeServerLedger.OpenCodeServerLedger,
                OpenCodeServerLedger.OpenCodeServerLedger.of({
                  track: () => Effect.succeed(Effect.void),
                }),
              ),
            ),
          ),
        ),
      );

      expect(server.serverPassword).toMatch(/^[\w-]{43}$/);
      expect(yield* fs.readFileString(receivedPath)).toBe(server.serverPassword);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the checkout's own config out unless the caller loads it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-opencode-project-" });
      const binaryPath = path.join(tempDir, "opencode");
      const receivedPath = path.join(tempDir, "received");
      yield* fs.writeFileString(
        binaryPath,
        [
          "#!/bin/sh",
          `printf '%s|%s' "$OPENCODE_CONFIG_PROJECT_DISABLE" "$OPENCODE_DISABLE_PROJECT_CONFIG" > "${receivedPath}"`,
          'echo "opencode server listening on http://127.0.0.1:4096"',
          "",
        ].join("\n"),
      );
      yield* fs.chmod(binaryPath, 0o755);
      const runtime = yield* OpenCodeRuntime.OpenCodeRuntime.pipe(
        Effect.provide(
          OpenCodeRuntime.layer.pipe(
            Layer.provide(
              Layer.succeed(
                OpenCodeServerLedger.OpenCodeServerLedger,
                OpenCodeServerLedger.OpenCodeServerLedger.of({
                  track: () => Effect.succeed(Effect.void),
                }),
              ),
            ),
          ),
        ),
      );
      const received = (loadsProjectConfig?: boolean) =>
        runtime
          .startOpenCodeServerProcess({
            binaryPath,
            directory: tempDir,
            port: 4096,
            environment: {
              PATH: process.env.PATH,
              OPENCODE_CONFIG_PROJECT_DISABLE: "0",
              OPENCODE_DISABLE_PROJECT_CONFIG: "0",
            },
            ...(loadsProjectConfig === undefined ? {} : { loadsProjectConfig }),
            verify: () => Effect.succeed("1.0.0"),
          })
          .pipe(Effect.andThen(fs.readFileString(receivedPath)), Effect.scoped);

      expect(yield* received()).toBe("1|1");
      expect(yield* received(false)).toBe("1|1");
      expect(yield* received(true)).toBe("0|0");

      // Exiting before it listens keeps the connect path off the network.
      const exitingPath = path.join(tempDir, "opencode-exits");
      const connectedPath = path.join(tempDir, "connected");
      yield* fs.writeFileString(
        exitingPath,
        [
          "#!/bin/sh",
          `printf '%s|%s' "$OPENCODE_CONFIG_PROJECT_DISABLE" "$OPENCODE_DISABLE_PROJECT_CONFIG" > "${connectedPath}"`,
          "exit 1",
          "",
        ].join("\n"),
      );
      yield* fs.chmod(exitingPath, 0o755);
      const connected = (loadsProjectConfig: boolean) =>
        fs.remove(connectedPath, { force: true }).pipe(
          Effect.andThen(
            runtime
              .connectToOpenCodeServer({
                binaryPath: exitingPath,
                directory: tempDir,
                port: 4096,
                timeoutMs: 5_000,
                environment: {
                  PATH: process.env.PATH,
                  OPENCODE_CONFIG_PROJECT_DISABLE: "0",
                  OPENCODE_DISABLE_PROJECT_CONFIG: "0",
                },
                loadsProjectConfig,
              })
              .pipe(Effect.scoped, Effect.ignore),
          ),
          Effect.andThen(fs.readFileString(connectedPath)),
        );

      expect(yield* connected(false)).toBe("1|1");
      expect(yield* connected(true)).toBe("0|0");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
