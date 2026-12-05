// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";
import { FetchHttpClient } from "effect/http";

import { makeCli } from "../binCli.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET } from "../cloud/CliState.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
} from "../cloud/config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { acquireRelayClientForLink } from "./connect.ts";
import { resolveHostCliCommand } from "./invocation.ts";

const managedExecutable = {
  status: "available",
  executablePath: "/tmp/cloudflared",
  source: "managed",
  version: RelayClient.CLOUDFLARED_VERSION,
} as const;

it.effect("does not install the relay client when the user declines the managed download", () =>
  Effect.gen(function* () {
    let installCalls = 0;
    const result = yield* acquireRelayClientForLink(
      {
        resolve: Effect.succeed({
          status: "missing",
          version: RelayClient.CLOUDFLARED_VERSION,
        }),
        install: Effect.sync(() => {
          installCalls += 1;
          return managedExecutable;
        }),
        installWithProgress: () =>
          Effect.sync(() => {
            installCalls += 1;
            return managedExecutable;
          }),
        pruneManagedVersions: Effect.void,
      },
      () => Effect.succeed(false),
      () => Effect.void,
    );

    assert.isTrue(Option.isNone(result));
    assert.equal(installCalls, 0);
  }),
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect next steps",
  (it) => {
    it.effect.each([
      { subcommand: "status", hint: "connect link" },
      { subcommand: "publish", hint: "connect login" },
    ])("t3 connect $subcommand names `t3 $hint` with --base-dir", ({ subcommand, hint }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-hint-test-" });

        yield* Command.runWith(makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
          "connect",
          subcommand,
          "--base-dir",
          baseDir,
        ]);

        const { command } = yield* resolveHostCliCommand(hint, ["--base-dir", baseDir]);
        assert.include((yield* TestConsole.logLines).join("\n"), `\`${command}\``);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      ),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect unlink and status",
  (it) => {
    const runConnect = (
      recordedPid: number,
      options?: {
        readonly portFreed?: boolean;
        readonly command?: "unlink" | "status";
        readonly linkMode?: "managed" | "publish_only";
        /** Linked from desktop, web, or mobile: no CLI-desired link is stored. */
        readonly linkedByApp?: boolean;
      },
    ) =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const warnings: Array<string> = [];
        const server = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server>((resume) => {
            const listening = NodeHttp.createServer((request, response) => {
              requests.push(`${request.method} ${request.url}`);
              response.writeHead(200, { "content-type": "application/json" });
              response.end(JSON.stringify({ ok: true, endpointRuntimeStatus: null }));
            });
            listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
          }),
          (listening) => Effect.sync(() => listening.close()),
        );
        const address = server.address();
        if (address === null || typeof address === "string") {
          return yield* Effect.die(new Error("Expected a TCP address"));
        }
        if (options?.portFreed) {
          yield* Effect.callback<void>((resume) => {
            server.close(() => resume(Effect.void));
          });
        }

        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-unlink-test-" });
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: address.port,
        });
        yield* persistServerRuntimeState({
          path: `${baseDir}/userdata/server-runtime.json`,
          state: { ...state, pid: recordedPid },
        });
        if (options?.command === "status") {
          // Status asks the server for reachability only for a managed link.
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* options.linkedByApp
            ? Effect.all([
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${CLOUD_LINKED_USER_ID}.bin`,
                  "user_app_linked",
                ),
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${CLOUD_ENDPOINT_RUNTIME_CONFIG}.bin`,
                  "{}",
                ),
                fs.writeFileString(
                  `${baseDir}/userdata/secrets/${RELAY_ENVIRONMENT_CREDENTIAL_SECRET}.bin`,
                  "relay_credential",
                ),
              ])
            : fs.writeFileString(
                `${baseDir}/userdata/secrets/${CLOUD_CLI_DESIRED_LINK_SECRET}.bin`,
                options.linkMode ?? "managed",
              );
        }

        yield* Command.runWith(makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
          "connect",
          options?.command ?? "unlink",
          "--base-dir",
          baseDir,
        ]).pipe(
          // TestConsole has no reader for Console.warn.
          Effect.updateService(Console.Console, (console) => ({
            ...console,
            warn: (...args: ReadonlyArray<unknown>) => {
              warnings.push(args.join(" "));
            },
          })),
        );

        return { requests, warnings, printed: (yield* TestConsole.logLines).join("\n") };
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
          ),
        ),
      );

    // Above Linux's PID ceiling, as in pair.test.ts: no process can hold it.
    const deadPid = 4_194_305;

    it.effect("does not tell the user to restart a server that is gone", () =>
      Effect.gen(function* () {
        const { printed, warnings } = yield* runConnect(deadPid, { portFreed: true });

        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "Restart that server");
      }),
    );

    it.effect("warns that a server that is gone may have left its connector running", () =>
      Effect.gen(function* () {
        const { warnings } = yield* runConnect(deadPid, { portFreed: true });

        assert.include(warnings.join("\n"), "its cloudflared process may still be running");
      }),
    );

    it.effect("does not send a token to whatever took over a dead server's port", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(deadPid);

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status does not send a token to whatever took over a dead server's port", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(deadPid, { command: "status" });

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status asks a running server to check reachability", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(process.pid, { command: "status" });

        assert.deepEqual(requests, ["POST /api/connect/reachability"]);
      }),
    );

    it.effect("status checks reachability for an environment linked from the app", () =>
      Effect.gen(function* () {
        const { requests, printed } = yield* runConnect(process.pid, {
          command: "status",
          linkedByApp: true,
        });

        assert.deepEqual(requests, ["POST /api/connect/reachability"]);
        assert.notInclude(printed, "Exposure: disabled");
        assert.notInclude(printed, "Authorization: missing");
        assert.notInclude(printed, "Next:");
      }),
    );

    it.effect("status does not report a publish-only link as exposed", () =>
      Effect.gen(function* () {
        const { printed } = yield* runConnect(process.pid, {
          command: "status",
          linkMode: "publish_only",
        });

        assert.include(printed, "Exposure: publish-only");
        assert.notInclude(printed, "Other devices can reach this machine");
      }),
    );

    it.effect("asks a running server to stop its tunnel", () =>
      Effect.gen(function* () {
        const { requests, printed, warnings } = yield* runConnect(process.pid);

        assert.deepEqual(requests, ["POST /api/connect/unlink"]);
        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "cloudflared process");
      }),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect link next step",
  (it) => {
    it.effect("tells the user to restart a server that is already running, not to start one", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-link-test-" });
        const relayClientPath = `${baseDir}/bin/cloudflared`;
        yield* fs.makeDirectory(`${baseDir}/bin`, { recursive: true });
        yield* fs.writeFileString(
          relayClientPath,
          `#!/bin/sh\necho "cloudflared version ${RelayClient.CLOUDFLARED_VERSION}"\n`,
        );
        yield* fs.chmod(relayClientPath, 0o755);
        yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
        yield* fs.writeFileString(
          `${baseDir}/userdata/secrets/cloud-cli-oauth-token.bin`,
          JSON.stringify({
            accessToken: "access",
            refreshToken: "refresh",
            expiresAtEpochMs: 4_102_444_800_000,
            identity: "user@example.com",
          }),
        );
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: 3773,
        });
        yield* persistServerRuntimeState({
          path: `${baseDir}/userdata/server-runtime.json`,
          state: { ...state, pid: process.pid },
        });

        yield* Command.runWith(makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
          "connect",
          "link",
          "--headless",
          "--base-dir",
          baseDir,
        ]).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({ env: { T3CODE_CLOUDFLARED_PATH: relayClientPath } }),
            ),
          ),
        );

        const printed = (yield* TestConsole.logLines).join("\n");
        const restart = yield* resolveHostCliCommand("service restart", ["--base-dir", baseDir]);
        const serve = yield* resolveHostCliCommand("serve", ["--base-dir", baseDir]);
        assert.include(printed, "✓ Authorized as user@example.com");
        assert.include(printed, `\`${restart.command}\``);
        assert.notInclude(printed, `\`${serve.command}\``);
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(Layer.fresh(TestConsole.layer)),
      ),
    );
  },
);

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect with a CLI signed in to another account",
  (it) => {
    it.effect.each(["login", "link"] as const)(
      "t3 connect %s names the account conflict instead of signing in",
      (subcommand) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-account-test-" });
          const relayClientPath = `${baseDir}/bin/cloudflared`;
          yield* fs.makeDirectory(`${baseDir}/bin`, { recursive: true });
          yield* fs.writeFileString(
            relayClientPath,
            `#!/bin/sh\necho "cloudflared version ${RelayClient.CLOUDFLARED_VERSION}"\n`,
          );
          yield* fs.chmod(relayClientPath, 0o755);
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/cloud-cli-oauth-token.bin`,
            JSON.stringify({
              accessToken: "access-b",
              refreshToken: "refresh-b",
              expiresAtEpochMs: 4_102_444_800_000,
              identity: "b@example.com",
            }),
          );
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${CLOUD_LINKED_USER_ID}.bin`,
            "user_a",
          );
          const encodeJwtPart = (value: unknown) =>
            Buffer.from(JSON.stringify(value)).toString("base64url");
          const requests: Array<string> = [];
          const fetch: typeof globalThis.fetch = Object.assign(
            (input: Parameters<typeof globalThis.fetch>[0]) => {
              requests.push(String(input));
              return Promise.resolve(
                Response.json({
                  challenge: [
                    encodeJwtPart({ alg: "EdDSA" }),
                    encodeJwtPart({ sub: "user_b" }),
                    "c2ln",
                  ].join("."),
                  expiresAt: "2099-01-01T00:00:00.000Z",
                }),
              );
            },
            { preconnect: () => {} },
          );

          const exit = yield* Command.runWith(makeCli({ cloudEnabled: true }), {
            version: "0.0.0",
          })(["connect", subcommand, "--headless", "--base-dir", baseDir]).pipe(
            Effect.provideService(FetchHttpClient.Fetch, fetch),
            Effect.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({
                  env: {
                    T3CODE_CLOUDFLARED_PATH: relayClientPath,
                    T3CODE_RELAY_URL: "https://relay.example.test",
                  },
                }),
              ),
            ),
            Effect.exit,
          );

          assert.deepStrictEqual(requests, [
            "https://relay.example.test/v1/client/environment-link-challenges",
          ]);
          assert.isTrue(Exit.isFailure(exit));
          assert.include(String(Exit.isFailure(exit) ? exit.cause : ""), "different account");
          const printed = (yield* TestConsole.logLines).join("\n");
          assert.notInclude(printed, "✓ Signed in");
          assert.notInclude(printed, "✓ Authorized");
          assert.isFalse(
            yield* fs.exists(`${baseDir}/userdata/secrets/${CLOUD_CLI_DESIRED_LINK_SECRET}.bin`),
          );
        }).pipe(
          Effect.scoped,
          Effect.provideService(HostProcess.Environment, {}),
          Effect.provide(Layer.fresh(TestConsole.layer)),
        ),
    );
  },
);
