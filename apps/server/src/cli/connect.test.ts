// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the Node HTTP boundary.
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
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Option from "effect/Option";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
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
import { persistLiveServerRuntimeState } from "../testUtils/liveServerRuntime.ts";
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
        /** No server holds this test home's ownership lock. */
        readonly lockReleased?: boolean;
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
        const statePath = `${baseDir}/userdata/server-runtime.json`;
        yield* options?.lockReleased
          ? persistServerRuntimeState({
              path: statePath,
              state: { ...state, pid: recordedPid, ownerId: "released-owner" },
            })
          : persistLiveServerRuntimeState({
              path: statePath,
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

        yield* runCliWith(["connect", options?.command ?? "unlink", "--base-dir", baseDir], {
          version: "0.0.0",
          cloudEnabled: true,
        }).pipe(
          // TestConsole has no reader for Console.warn.
          Effect.updateService(Console.Console, (console) => ({
            ...console,
            warn: (...args: ReadonlyArray<unknown>) => {
              warnings.push(args.join(" "));
            },
          })),
        );

        return { baseDir, requests, warnings, printed: (yield* TestConsole.logLines).join("\n") };
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
            Layer.fresh(TestConsole.layer),
            FetchHttpClient.layer,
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

    it.effect.each(["unlink", "status"] as const)(
      "%s does not send a token when the recorded PID is live but no server holds the lock",
      (command) =>
        Effect.gen(function* () {
          const { requests } = yield* runConnect(process.pid, { command, lockReleased: true });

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
        const { baseDir, requests, printed, warnings } = yield* runConnect(process.pid);

        assert.deepEqual(requests, ["POST /api/connect/unlink"]);
        assert.include(printed, "OpenConnect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "cloudflared process");
        const { command } = yield* resolveHostCliCommand("connect login", ["--base-dir", baseDir]);
        assert.include(warnings.join("\n"), command);
      }),
    );
  },
);
it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect link next step",
  (it) => {
    it.effect("skips cloudflared preflight/install when linking against OpenConnect", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-connect-openconnect-skip-test-",
        });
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

        yield* runCliWith(["connect", "link", "--headless", "--base-dir", baseDir], {
          version: "0.0.0",
          cloudEnabled: true,
        }).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnv({
                env: {
                  T3CODE_RELAY_URL: "https://openconnect.example.test",
                  T3CODE_CLOUDFLARED_PATH: `${baseDir}/missing/cloudflared`,
                },
              }),
            ),
          ),
        );

        const printed = (yield* TestConsole.logLines).join("\n");
        assert.include(printed, "✓ Authorized as user@example.com");
        assert.notInclude(printed, "Relay client ready");
        assert.notInclude(printed, "OpenConnect setup cancelled");
      }).pipe(
        Effect.scoped,
        Effect.provideService(HostProcess.Environment, {}),
        Effect.provide(Layer.merge(Layer.fresh(TestConsole.layer), FetchHttpClient.layer)),
      ),
    );
  },
);
