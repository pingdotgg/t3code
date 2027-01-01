// oxlint-disable effecttsgo/node-builtin-import -- CLI integration exercises the Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Option from "effect/Option";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";
import { CLOUD_CLI_DESIRED_LINK_SECRET } from "../cloud/CliState.ts";
import {
  PUBLISH_AGENT_ACTIVITY_SECRET,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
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
  "t3 connect unlink and status",
  (it) => {
    const runConnect = (
      recordedPid: number,
      command: "unlink" | "status" | "link" = "unlink",
      secrets: Readonly<Record<string, string>> = {},
      flags: ReadonlyArray<string> = [],
      env: Readonly<Record<string, string>> = {},
      layerHttp: Layer.Layer<HttpClient.HttpClient> = FetchHttpClient.layer,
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
                  command === "status"
                    ? {
                        status: "reachable",
                        checkedAt: "2026-12-27T00:00:00.000Z",
                        readyConnections: 4,
                        protocol: "quic",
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
          state: { ...state, pid: recordedPid },
        });
        const secretsDir = `${baseDir}/userdata/secrets`;
        yield* fs.makeDirectory(secretsDir, { recursive: true });
        const initial =
          command === "status"
            ? { [CLOUD_CLI_DESIRED_LINK_SECRET]: "managed", ...secrets }
            : secrets;
        for (const [key, value] of Object.entries(initial)) {
          yield* fs.writeFileString(`${secretsDir}/${key}.bin`, value);
        }

        const exit = yield* Effect.exit(
          runCliWith(["connect", command, ...flags, "--base-dir", baseDir], {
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
          ),
        );
        if (command !== "link" && Exit.isFailure(exit)) return yield* Effect.failCause(exit.cause);
        const desired = yield* fs.exists(`${secretsDir}/${CLOUD_CLI_DESIRED_LINK_SECRET}.bin`);
        const publishing = yield* fs.exists(`${secretsDir}/${PUBLISH_AGENT_ACTIVITY_SECRET}.bin`);
        return {
          baseDir,
          requests,
          warnings,
          exit,
          desired,
          publishing,
          printed: (yield* TestConsole.logLines).join("\n"),
        };
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(
            ConfigProvider.layer(ConfigProvider.fromEnv({ env })),
            Layer.fresh(TestConsole.layer),
            layerHttp,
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
        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "cloudflared process");
        const { command } = yield* resolveHostCliCommand("connect login", ["--base-dir", baseDir]);
        assert.include(warnings.join("\n"), command);
      }),
    );

    const makeAccessToken = (sub: string) =>
      `${Base64Url.encode(JSON.stringify({ alg: "none" }))}.${Base64Url.encode(JSON.stringify({ sub }))}.`;

    it.effect(
      "status reports an account mismatch in human and JSON output instead of reachable",
      () =>
        Effect.gen(function* () {
          const expiresAtEpochMs = (yield* Clock.currentTimeMillis) + 3_600_000;
          const secrets = {
            [CLOUD_LINKED_USER_ID]: "user_old",
            "cloud-cli-oauth-token": JSON.stringify({
              accessToken: makeAccessToken("user_new"),
              refreshToken: "refresh-token",
              expiresAtEpochMs,
            }),
          };

          const human = yield* runConnect(process.pid, "status", secrets);
          assert.include(human.printed, "provisioned (different account)");
          assert.include(human.printed, "user_old");
          assert.include(human.printed, "user_new");
          assert.include(
            human.printed,
            "The tunnel is still connected under user_old, not user_new.",
          );
          assert.notInclude(human.printed, "Other devices can reach this machine");
          for (const action of ["unlink", "link", "publish"]) {
            const { command } = yield* resolveHostCliCommand(`connect ${action}`, [
              "--base-dir",
              human.baseDir,
            ]);
            assert.include(human.printed, command);
          }

          const json = yield* runConnect(deadPid, "status", secrets, ["--json"]);
          const parsed = JSON.parse(json.printed) as {
            linked: boolean;
            revoked: boolean;
            accountMismatch: boolean;
            cloudUserId: string | null;
            authorizedCloudUserId: string | null;
          };
          assert.equal(parsed.linked, true);
          assert.equal(parsed.revoked, false);
          assert.equal(parsed.accountMismatch, true);
          assert.equal(parsed.cloudUserId, "user_old");
          assert.equal(parsed.authorizedCloudUserId, "user_new");
        }),
    );

    it.effect("status does not report an account mismatch when the stored link is revoked", () =>
      Effect.gen(function* () {
        const expiresAtEpochMs = (yield* Clock.currentTimeMillis) + 3_600_000;
        const result = yield* runConnect(
          deadPid,
          "status",
          {
            [CLOUD_LINKED_USER_ID]: "user_old",
            [CLOUD_LINK_REVOKED]: "true",
            "cloud-cli-oauth-token": JSON.stringify({
              accessToken: "opaque-token",
              refreshToken: "refresh-token",
              expiresAtEpochMs,
              cloudUserId: "user_new",
            }),
          },
          ["--json"],
        );
        const parsed = JSON.parse(result.printed) as {
          revoked: boolean;
          accountMismatch: boolean;
        };
        assert.equal(parsed.revoked, true);
        assert.equal(parsed.accountMismatch, false);
      }),
    );

    it.effect(
      "link rejects switching away from a non-revoked linked account without saving desired state",
      () =>
        Effect.gen(function* () {
          const expiresAtEpochMs = (yield* Clock.currentTimeMillis) + 3_600_000;
          const secrets = {
            [CLOUD_LINKED_USER_ID]: "user_old",
            "cloud-cli-oauth-token": JSON.stringify({
              accessToken: "opaque-token",
              refreshToken: "refresh-token",
              expiresAtEpochMs,
              identity: "new@example.test",
              cloudUserId: "user_new",
            }),
          };
          const result = yield* runConnect(deadPid, "link", secrets, ["--headless"]);
          if (!Exit.isFailure(result.exit)) return assert.fail("Expected connect link to fail");
          assert.isFalse(result.desired);
          const failure = String(result.exit.cause);
          assert.include(failure, "user_old");
          assert.include(failure, "new@example.test (user_new)");
          assert.include(failure, "connect unlink");
          assert.include(failure, "connect link");

          const publishing = yield* runConnect(deadPid, "link", secrets, [
            "--publish-only",
            "--headless",
          ]);
          if (!Exit.isFailure(publishing.exit)) return assert.fail("Expected connect link to fail");
          assert.isFalse(publishing.desired);
          assert.isFalse(publishing.publishing);
          assert.include(String(publishing.exit.cause), "--publish-only");
        }),
    );

    it.effect(
      "treats a sign-in that names no account as unknown and confirms it before linking",
      () =>
        Effect.gen(function* () {
          const secrets = {
            [CLOUD_LINKED_USER_ID]: "user_old",
            "cloud-cli-oauth-token": JSON.stringify({
              accessToken: "oat_opaque",
              refreshToken: "refresh-token",
              expiresAtEpochMs: (yield* Clock.currentTimeMillis) + 3_600_000,
              identity: "new@example.test",
            }),
          };
          const status = yield* runConnect(deadPid, "status", secrets, ["--json"]);
          assert.isNull(JSON.parse(status.printed).accountMismatch);

          const linkAs = (sub: string) =>
            runConnect(
              deadPid,
              "link",
              secrets,
              ["--publish-only", "--headless"],
              {
                T3CODE_CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS50ZXN0JA==",
                T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth-client",
              },
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((request) =>
                  Effect.succeed(
                    HttpClientResponse.fromWeb(
                      request,
                      Response.json(
                        request.url.endsWith("/oauth/device_authorization")
                          ? {
                              device_code: "device-code",
                              user_code: "BCDF-GHJK",
                              verification_uri: "https://accounts.example.test/device",
                              expires_in: 600,
                              interval: 0,
                            }
                          : {
                              access_token: "oat_fresh",
                              refresh_token: "refresh-token-2",
                              id_token: makeAccessToken(sub),
                              expires_in: 3600,
                              token_type: "bearer",
                            },
                      ),
                    ),
                  ),
                ),
              ),
            );

          const other = yield* linkAs("user_new");
          if (!Exit.isFailure(other.exit)) return assert.fail("Expected connect link to fail");
          assert.include(String(other.exit.cause), "you are signed in as user_new");
          assert.isFalse(other.desired);
          assert.isFalse(other.publishing);

          const same = yield* linkAs("user_old");
          assert.isTrue(Exit.isSuccess(same.exit));
          assert.isTrue(same.desired);
        }),
    );
  },
);
