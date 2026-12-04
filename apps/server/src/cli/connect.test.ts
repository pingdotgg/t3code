// @effect-diagnostics nodeBuiltinImport:off - CLI integration exercises the Node HTTP boundary.
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as RelayClient from "@t3tools/shared/relayClient";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as TestConsole from "effect/testing/TestConsole";
import { Command } from "effect/cli";

import { makeCli } from "../binCli.ts";
import { REMOTE_ACCESS_SECRET } from "../cloud/RemoteAccess.ts";
import { LINKED_SECRET } from "../relay/SpacetimeRelay.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  accountTokenProblem,
  acquireRelayClientForLink,
  connectLinkNextStep,
  reportCloudDisconnectResults,
} from "./connect.ts";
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

it.effect("keeps disconnect causes in structured logs and out of console warnings", () => {
  const warnings: ReadonlyArray<unknown>[] = [];
  const logs: Readonly<Record<string, unknown>>[] = [];
  const testConsole = {
    ...globalThis.console,
    warn: (...args: ReadonlyArray<unknown>) => {
      warnings.push(args);
    },
  } satisfies Console.Console;
  const logger = Logger.make(({ fiber }) => {
    logs.push(fiber.getRef(References.CurrentLogAnnotations));
  });
  const liveFailure = "live unlink private diagnostic";
  const forgetFailure = "forget links private diagnostic";

  return reportCloudDisconnectResults({
    clearAuthorization: true,
    liveResult: {
      status: "failed",
      cause: Cause.fail(new Error(liveFailure)),
    },
    forgetResult: Exit.failCause(Cause.die(new Error(forgetFailure))),
  }).pipe(
    Effect.provideService(Console.Console, testConsole),
    Effect.provide(Logger.layer([logger], { mergeWithExisting: false })),
    Effect.tap(() =>
      Effect.sync(() => {
        assert.lengthOf(warnings, 2);
        const warningText = warnings.flat().map(String).join("\n");
        assert.include(warningText, "running server could not finish unlinking");
        assert.include(warningText, "Could not remove this environment's account links");
        assert.notInclude(warningText, liveFailure);
        assert.notInclude(warningText, forgetFailure);
        assert.deepEqual(
          logs.map(({ operation, clearAuthorization }) => ({ operation, clearAuthorization })),
          [
            { operation: "live-server-unlink", clearAuthorization: true },
            { operation: "forget-environment-links", clearAuthorization: true },
          ],
        );
        const loggedCauses = logs.map((log) => String(log.cause)).join("\n");
        assert.include(loggedCauses, liveFailure);
        assert.include(loggedCauses, forgetFailure);
      }),
    ),
  );
});

it("links with the CLI token only when it's a JWT from the account's Clerk instance", () => {
  const issuer = "https://clerk.example.test";
  const jwt = (claims: object) =>
    `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.sig`;
  assert.strictEqual(accountTokenProblem(jwt({ iss: issuer, sub: "user_1" }), issuer), null);
  assert.match(accountTokenProblem("oat_opaque", issuer) ?? "", /opaque access token/);
  assert.include(
    accountTokenProblem(jwt({ iss: "https://other.test", sub: "user_1" }), issuer) ?? "",
    "issued by https://other.test",
  );
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, NetService.layer))(
  "t3 connect next steps",
  (it) => {
    it.effect("t3 connect status names `t3 connect link` with --base-dir", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-connect-hint-test-" });

        yield* Command.runWith(makeCli({ cloudEnabled: true }), { version: "0.0.0" })([
          "connect",
          "status",
          "--base-dir",
          baseDir,
        ]);

        const { command } = yield* resolveHostCliCommand("connect link", ["--base-dir", baseDir]);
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
        /** The stored remote access intent; legacy CLIs wrote "publish_only". */
        readonly remoteAccess?: "managed" | "publish_only";
        /** Linked from desktop, web, or mobile: no CLI credential is stored. */
        readonly linkedByApp?: boolean;
        /** The running server's tunnel, when linked from the app. */
        readonly tunnel?: "ready" | "off";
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
              response.end(
                JSON.stringify(
                  request.url === "/api/connect/reachability"
                    ? {
                        status: "reachable",
                        checkedAt: "2026-11-24T00:00:00.000Z",
                        readyConnections: 4,
                        protocol: "quic",
                      }
                    : options?.linkedByApp
                      ? {
                          linked: true,
                          remoteAccess: true,
                          tunnel:
                            options.tunnel === "off"
                              ? { status: "off" }
                              : { status: "ready", hostname: "env.example.test" },
                        }
                      : { linked: false, remoteAccess: false, tunnel: { status: "off" } },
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
          // Status asks the server about its tunnel only while remote access is wanted.
          yield* fs.makeDirectory(`${baseDir}/userdata/secrets`, { recursive: true });
          yield* fs.writeFileString(
            `${baseDir}/userdata/secrets/${REMOTE_ACCESS_SECRET}.bin`,
            options.remoteAccess ?? "managed",
          );
          if (options.linkedByApp) {
            yield* fs.writeFileString(`${baseDir}/userdata/secrets/${LINKED_SECRET}.bin`, "1");
          }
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

        return {
          requests,
          warnings,
          printed: (yield* TestConsole.logLines).join("\n"),
          baseDir,
        };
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

    it.effect("status asks a running server for its tunnel", () =>
      Effect.gen(function* () {
        const { requests } = yield* runConnect(process.pid, { command: "status" });

        assert.deepEqual(requests, ["GET /api/connect/link-state"]);
      }),
    );

    it.effect("status reports an environment linked from the app", () =>
      Effect.gen(function* () {
        const { requests, printed } = yield* runConnect(process.pid, {
          command: "status",
          linkedByApp: true,
        });

        assert.deepEqual(requests, [
          "GET /api/connect/link-state",
          "POST /api/connect/reachability",
        ]);
        assert.include(
          printed,
          "✓ Other devices can reach this machine · Tunnel connected · 4 connections · QUIC",
        );
        assert.notInclude(printed, "Exposure: disabled");
        assert.notInclude(printed, "Authorization: missing");
        assert.notInclude(printed, "Next:");
      }),
    );

    it.effect("status names the fix for a tunnel that is off with --base-dir", () =>
      Effect.gen(function* () {
        const { printed, baseDir } = yield* runConnect(process.pid, {
          command: "status",
          linkedByApp: true,
          tunnel: "off",
        });

        const hint = (subcommand: string) =>
          resolveHostCliCommand(subcommand, ["--base-dir", baseDir]).pipe(
            Effect.map(({ command }) => `\`${command}\``),
          );
        assert.include(printed, "The T3 Connect tunnel is off");
        assert.include(printed, yield* hint("service status"));
        assert.include(printed, yield* hint("connect status"));
      }),
    );

    it.effect("status does not report a legacy publish-only link as exposed", () =>
      Effect.gen(function* () {
        const { requests, printed } = yield* runConnect(process.pid, {
          command: "status",
          remoteAccess: "publish_only",
        });

        assert.deepEqual(requests, []);
        assert.include(printed, "Exposure: disabled");
      }),
    );

    it.effect("asks a running server to unlink", () =>
      Effect.gen(function* () {
        const { requests, printed, warnings } = yield* runConnect(process.pid);

        assert.deepEqual(requests, ["POST /api/connect/unlink"]);
        assert.include(printed, "T3 Connect is disabled locally.");
        assert.notInclude(warnings.join("\n"), "cloudflared process");
      }),
    );
  },
);

describe("connectLinkNextStep", () => {
  const hints = { serve: "t3 serve", restart: "t3 service restart" };

  it("tells the user to restart a running server that didn't take the link, not to start one", () => {
    const next = connectLinkNextStep("failed", hints);
    assert.include(next, "`t3 service restart`");
    assert.notInclude(next, "`t3 serve`");
  });

  it("tells the user to start a server when none is running", () => {
    assert.include(connectLinkNextStep("not-running", hints), "`t3 serve`");
    assert.include(connectLinkNextStep("server-gone", hints), "`t3 serve`");
  });

  it("has no next step when the running server took the link", () => {
    assert.isNull(connectLinkNextStep("succeeded", hints));
  });
});
