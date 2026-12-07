// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { makeCli } from "../binCli.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  CLOUD_CLI_DESIRED_LINK_SECRET,
  CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET,
} from "../cloud/CliState.ts";
import * as CliTokenManager from "../cloud/CliTokenManager.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
} from "../cloud/config.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  acquireRelayClientForLink,
  disconnectCloud,
  linkEnvironmentForConnect,
} from "./connect.ts";
import { HttpClient } from "effect/http";
import { AuthSessionId, EnvironmentId } from "@t3tools/contracts";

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

    it.effect("asks a running server to stop its tunnel", () =>
      Effect.gen(function* () {
        const { requests, printed, warnings } = yield* runConnect(process.pid);

        assert.deepEqual(requests, ["POST /api/connect/unlink"]);
        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "cloudflared process");
      }),
    );

    it.effect(
      "surfaces local revocation failure when disconnectCloud cannot clear SQLite access",
      () =>
        Effect.gen(function* () {
          const warnings: Array<string> = [];
          const result = yield* disconnectCloud({ clearAuthorization: false }).pipe(
            Effect.updateService(Console.Console, (console) => ({
              ...console,
              warn: (...args: ReadonlyArray<unknown>) => {
                warnings.push(args.join(" "));
              },
            })),
          );
          const printed = (yield* TestConsole.logLines).join("\n");

          assert.equal(result.status, "failed");
          assert.notInclude(printed, "T3 Connect is disabled locally.");
          assert.include(
            warnings.join("\n"),
            "local cloud-connect sessions or credentials could not be revoked",
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              ServerConfig.layerTest(process.cwd(), { prefix: "t3-disconnect-fail-test-" }),
              Layer.mock(ServerSecretStore.ServerSecretStore)({
                get: () => Effect.succeedNone,
                set: () => Effect.void,
                remove: () => Effect.void,
              }),
              Layer.mock(CliTokenManager.CloudCliTokenManager)({
                getExisting: Effect.succeedNone,
              }),
              Layer.mock(ServerEnvironment.ServerEnvironmentIdentity)({
                getEnvironmentId: Effect.succeed(EnvironmentId.make("env_cli")),
              }),
              Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                revokeCloudConnectAccess: () =>
                  Effect.fail(
                    new EnvironmentAuth.ServerAuthSessionRevocationError({
                      cause: new Error("database locked"),
                    }),
                  ),
              }),
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make(() => Effect.die("unused")),
              ),
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        ),
    );

    it.effect.each(["unlink", "logout"] as const)(
      "connect %s sets a non-zero exit code when local revocation fails",
      (subcommand) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const baseDir = yield* fs.makeTempDirectoryScoped({
            prefix: `t3-connect-${subcommand}-exit-test-`,
          });
          const dbPath = `${baseDir}/userdata/statev2.sqlite`;
          yield* fs.makeDirectory(`${baseDir}/userdata`, { recursive: true });
          const dbLayer = AuthSessions.layer.pipe(
            Layer.provideMerge(SqlitePersistence.layerFromPath(dbPath)),
          );
          yield* Effect.gen(function* () {
            const sessions = yield* AuthSessions.AuthSessionRepository;
            const sql = yield* SqlClient.SqlClient;
            yield* sessions.create({
              sessionId: AuthSessionId.make(`sess_${subcommand}_fail`),
              subject: "cloud-connect",
              scopes: ["orchestration:read"],
              method: "bearer-access-token",
              client: {
                label: "Cloud Connect",
                ipAddress: null,
                userAgent: null,
                deviceType: "desktop",
                os: null,
                browser: null,
              },
              issuedAt: DateTime.makeUnsafe("2026-01-01T00:00:00.000Z"),
              expiresAt: DateTime.makeUnsafe("2099-01-01T00:00:00.000Z"),
            });
            yield* sql`CREATE TRIGGER fail_auth_session_revoke BEFORE UPDATE ON auth_sessions BEGIN SELECT RAISE(ABORT, 'simulated sqlite failure'); END`;
          }).pipe(Effect.provide(dbLayer));

          const warnings: Array<string> = [];
          const previousExitCode = process.exitCode;
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              process.exitCode = undefined;
            }),
            () =>
              Effect.sync(() => {
                process.exitCode = previousExitCode;
              }),
          );

          yield* Command.runWith(makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
            "connect",
            subcommand,
            "--base-dir",
            baseDir,
          ]).pipe(
            Effect.updateService(Console.Console, (console) => ({
              ...console,
              warn: (...args: ReadonlyArray<unknown>) => {
                warnings.push(args.join(" "));
              },
            })),
          );

          const exitCode = process.exitCode;
          const printed = (yield* TestConsole.logLines).join("\n");

          assert.equal(exitCode, 1);
          assert.notInclude(printed, "T3 Connect is disabled locally.");
          assert.include(
            warnings.join("\n"),
            "local cloud-connect sessions or credentials could not be revoked",
          );
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
              Layer.fresh(TestConsole.layer),
            ),
          ),
        ),
    );

    it.effect.each([false, true] as const)(
      "linkEnvironmentForConnect preserves owner and records replacement intent when stored link has no confirmed revocation (unconfirmedMark=%s)",
      (unconfirmedMark) =>
        Effect.gen(function* () {
          const secrets = new Map<string, Uint8Array>([
            [CLOUD_LINKED_USER_ID, new TextEncoder().encode("user-owner")],
            [RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("old-cred")],
            ...(unconfirmedMark
              ? ([[CLOUD_LINK_REVOKED, new TextEncoder().encode("true")]] as const)
              : []),
          ]);
          const result = yield* linkEnvironmentForConnect({
            headless: true,
            publishOnly: true,
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                Layer.mock(ServerSecretStore.ServerSecretStore)({
                  get: (key) => Effect.succeed(Option.fromUndefinedOr(secrets.get(key))),
                  set: (key, value) =>
                    Effect.sync(() => {
                      secrets.set(key, value);
                    }),
                  remove: (key) =>
                    Effect.sync(() => {
                      secrets.delete(key);
                    }),
                }),
                Layer.mock(CliTokenManager.CloudCliTokenManager)({
                  getExisting: Effect.succeedSome({
                    accessToken: "cli-token",
                    refreshToken: "refresh-token",
                    expiresAtEpochMs: Date.UTC(2099, 0, 1),
                    identity: "user@example.test",
                  }),
                }),
                Layer.mock(EnvironmentAuth.EnvironmentAuth)({
                  revokeCloudConnectAccess: () => Effect.void,
                }),
                Layer.mock(RelayClient.RelayClient)({}),
                Layer.succeed(
                  HttpClient.HttpClient,
                  HttpClient.make(() => Effect.die("unused")),
                ),
                ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
                Layer.fresh(TestConsole.layer),
              ),
            ),
          );

          assert.deepEqual(result, { identity: "user@example.test" });
          assert.equal(new TextDecoder().decode(secrets.get(CLOUD_LINKED_USER_ID)), "user-owner");
          assert.isTrue(secrets.has(CLOUD_CLI_DESIRED_LINK_SECRET));
          assert.isTrue(secrets.has(CLOUD_CLI_REPLACE_REVOKED_LINK_SECRET));
        }),
    );
  },
);
