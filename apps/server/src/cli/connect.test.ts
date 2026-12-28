// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET } from "../cloud/CliState.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  RELAY_ISSUER_SECRET,
} from "../cloud/config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { resolveHostCliCommand } from "./invocation.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "cabricode connect unlink and status",
  (it) => {
    const runConnect = (
      recordedPid: number,
      command: "unlink" | "status" | "mcp url" = "unlink",
      secrets: Readonly<Record<string, string>> = {},
    ) =>
      Effect.gen(function* () {
        const requests: Array<string> = [];
        const warnings: Array<string> = [];
        const server = yield* Effect.acquireRelease(
          Effect.callback<NodeHttp.Server>((resume) => {
            const listening = NodeHttp.createServer((request, response) => {
              requests.push(`${request.method} ${request.url}`);
              response.writeHead(200, { "content-type": "application/json" });
              response.end(
                JSON.stringify(
                  request.url === "/.well-known/t3/environment"
                    ? {
                        environmentId: "environment-1",
                        label: "Machine",
                        platform: { os: "linux", arch: "x64" },
                        serverVersion: "1.0.0",
                        capabilities: { repositoryIdentity: true },
                      }
                    : { ok: true, endpointRuntimeStatus: null },
                ),
              );
            });
            listening.listen(0, "127.0.0.1", () => resume(Effect.succeed(listening)));
          }),
          (listening) => Effect.sync(() => listening.close()),
        );
        const address = server.address();
        if (address === null || typeof address === "string") {
          return yield* Effect.die(new Error("Expected a TCP address"));
        }

        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-unlink-test-" });
        const state = yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: address.port,
        });
        yield* persistServerRuntimeState({
          path: `${baseDir}/userdata/server-runtime.json`,
          state: {
            ...state,
            pid: recordedPid,
            ...(command === "mcp url" && {
              connectTunnel: { pid: recordedPid, hostname: "env.tunnels.test", unreachable: false },
            }),
          },
        });
        const stored = {
          // Status asks the server for reachability only for a managed link.
          ...(command === "status" && { [CLOUD_CLI_DESIRED_LINK_SECRET]: "managed" }),
          ...secrets,
        };
        yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
        for (const [name, value] of Object.entries(stored)) {
          yield* fs.writeFileString(`${baseDir}/userdata/secrets/${name}.bin`, value);
        }

        yield* runCliWith(
          [
            ...(command === "mcp url" ? ["mcp", "url"] : ["connect", command]),
            "--base-dir",
            baseDir,
          ],
          {
            version: "0.0.0",
            cloudEnabled: true,
          },
        ).pipe(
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
        const { requests } = yield* runConnect(deadPid, "status");

        assert.deepEqual(requests, []);
      }),
    );

    it.effect("status asks a running server to check reachability", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(process.pid, "status");

        assert.deepEqual(requests, ["POST /api/connect/reachability"]);
      }),
    );

    it.effect("asks a running server to stop its tunnel", () =>
      Effect.gen(function* () {
        const { baseDir, requests, printed, warnings } = yield* runConnect(process.pid);

        assert.deepEqual(requests, ["POST /api/connect/unlink"]);
        assert.include(printed, "CabriCode Cloud is disabled locally.");
        assert.notInclude(warnings.join("\n"), "cloudflared process");
        const { command } = yield* resolveHostCliCommand("connect login", ["--base-dir", baseDir]);
        assert.include(warnings.join("\n"), command);
      }),
    );

    it.effect.each([
      ["cabricode_tunnel", "https://env.tunnels.test:8443/mcp"],
      ["cloudflare_tunnel", "https://env.tunnels.test/mcp"],
    ] as const)("prints the MCP address %s serves", ([providerKind, url]) =>
      Effect.gen(function* () {
        const { printed } = yield* runConnect(process.pid, "mcp url", {
          [RELAY_ISSUER_SECRET]: "https://cloud.test:8443",
          [CLOUD_LINKED_USER_ID]: "user-1",
          [CLOUD_ENDPOINT_RUNTIME_CONFIG]: `{"providerKind":"${providerKind}","connectorToken":"t"}`,
        });

        assert.equal(printed, url);
      }),
    );
  },
);
