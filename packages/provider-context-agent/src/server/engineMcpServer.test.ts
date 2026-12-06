// @effect-diagnostics nodeBuiltinImport:off -- the token file is a real file in a temp folder, as the app writes it, and this package has no platform layer.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";

import { type McpServerTransport, ServerSettingsError } from "@t3tools/contracts";
import type {
  ProviderMcpServer,
  ProviderMcpServerResult,
} from "@t3tools/provider-core/server/ProviderHost";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as References from "effect/References";

import {
  engineMcpTokenFile,
  engineMcpTransport,
  engineMcpUrl,
  syncEngineMcpServer,
} from "./engineMcpServer.ts";

const APP_URL = "http://127.0.0.1:5173";
const FIRST_TOKEN = "a".repeat(64);
const SECOND_TOKEN = "b".repeat(64);

/** Reads real files, so the token file sits in a temp folder as the app writes it. */
const layerFiles = Layer.mergeAll(
  Path.layer,
  FileSystem.layerNoop({
    readFileString: (path) =>
      Effect.tryPromise({
        try: () => NodeFSP.readFile(path, "utf8"),
        catch: (cause) =>
          PlatformError.systemError({
            _tag: "NotFound",
            module: "FileSystem",
            method: "readFileString",
            pathOrDescriptor: path,
            cause,
          }),
      }),
  }),
);

/** A temp storage folder for one test, removed after it. */
const withStorage = <A, E, R>(use: (tokenFile: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return yield* Effect.acquireUseRelease(
      Effect.promise(() => NodeFSP.mkdtemp(path.join(NodeOS.tmpdir(), "context-agent-mcp-"))),
      (storage) => use(path.join(storage, "mcp-token")),
      (storage) => Effect.promise(() => NodeFSP.rm(storage, { recursive: true, force: true })),
    );
  });

const writeToken = (tokenFile: string, token: string) =>
  Effect.promise(() => NodeFSP.writeFile(tokenFile, `${token}\n`, { mode: 0o600 }));

/** A host side that only records what the provider asked for. */
const recordingServer = (keepResult: ProviderMcpServerResult = "added") => {
  const calls: Array<McpServerTransport | "release"> = [];
  const server: ProviderMcpServer = {
    keep: (transport) =>
      Effect.sync(() => {
        calls.push(transport);
        return keepResult;
      }),
    release: Effect.sync(() => {
      calls.push("release");
      return "removed" as const;
    }),
  };
  return { server, calls };
};

const engineTransport = (token: string) => engineMcpTransport({ url: `${APP_URL}/mcp`, token });

describe("context-agent engine MCP server", () => {
  it("sends the token only to an app on this machine", () => {
    assert.deepEqual(engineMcpUrl("http://127.0.0.1:5173/"), Option.some(`${APP_URL}/mcp`));
    assert.deepEqual(
      engineMcpUrl(" http://localhost:5190 "),
      Option.some("http://localhost:5190/mcp"),
    );
    assert.deepEqual(engineMcpUrl("http://[::1]:5173"), Option.some("http://[::1]:5173/mcp"));
    assert.deepEqual(engineMcpUrl("http://10.0.0.2:5173"), Option.none());
    assert.deepEqual(engineMcpUrl("https://agent.example.com"), Option.none());
    assert.deepEqual(engineMcpUrl("not a url"), Option.none());
  });

  it.effect("finds the token in CONTEXT_AGENT_HOME, else in the app's default storage folder", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* engineMcpTokenFile({
          environment: { CONTEXT_AGENT_HOME: "/data/agent" },
          home: "/Users/me",
        }),
        "/data/agent/mcp-token",
      );
      assert.equal(
        yield* engineMcpTokenFile({ environment: {}, home: "/Users/me" }),
        "/Users/me/.context-generactive-agent/mcp-token",
      );
    }).pipe(Effect.provide(Path.layer)),
  );

  it.effect("keeps the server at the app's endpoint with the token as a sensitive header", () =>
    withStorage((tokenFile) =>
      Effect.gen(function* () {
        const { server, calls } = recordingServer();
        const sync = syncEngineMcpServer({ server, enabled: true, appUrl: APP_URL, tokenFile });

        yield* writeToken(tokenFile, FIRST_TOKEN);
        yield* sync;
        assert.deepEqual(calls, [
          {
            type: "http",
            url: `${APP_URL}/mcp`,
            headers: [{ name: "Authorization", value: `Bearer ${FIRST_TOKEN}`, sensitive: true }],
          },
        ]);

        // The app made a new token: its file was removed and the app started again.
        yield* writeToken(tokenFile, SECOND_TOKEN);
        yield* sync;
        assert.deepEqual(calls, [engineTransport(FIRST_TOKEN), engineTransport(SECOND_TOKEN)]);
      }),
    ).pipe(Effect.provide(layerFiles)),
  );

  it.effect("leaves the server as it is while the token file is missing or holds no token", () =>
    withStorage((tokenFile) =>
      Effect.gen(function* () {
        const { server, calls } = recordingServer();
        const sync = syncEngineMcpServer({ server, enabled: true, appUrl: APP_URL, tokenFile });

        yield* sync;
        yield* writeToken(tokenFile, "not-a-token");
        yield* sync;
        assert.deepEqual(calls, []);
      }),
    ).pipe(Effect.provide(layerFiles)),
  );

  it.effect("releases the server when the provider is off or the app is not on this machine", () =>
    withStorage((tokenFile) =>
      Effect.gen(function* () {
        yield* writeToken(tokenFile, FIRST_TOKEN);

        const disabled = recordingServer();
        yield* syncEngineMcpServer({
          server: disabled.server,
          enabled: false,
          appUrl: APP_URL,
          tokenFile,
        });
        assert.deepEqual(disabled.calls, ["release"]);

        const remote = recordingServer();
        yield* syncEngineMcpServer({
          server: remote.server,
          enabled: true,
          appUrl: "http://10.0.0.2:5173",
          tokenFile,
        });
        assert.deepEqual(remote.calls, ["release"]);
      }),
    ).pipe(Effect.provide(layerFiles)),
  );

  it.effect("never logs the token", () =>
    withStorage((tokenFile) =>
      Effect.gen(function* () {
        const lines: Array<string> = [];
        const captureLogs = Effect.provide(
          Layer.mergeAll(
            Logger.layer([Logger.make((entry) => lines.push(Logger.formatLogFmt.log(entry)))], {
              mergeWithExisting: false,
            }),
            Layer.succeed(References.MinimumLogLevel, "All"),
          ),
        );
        yield* writeToken(tokenFile, FIRST_TOKEN);

        yield* syncEngineMcpServer({
          server: recordingServer("added").server,
          enabled: true,
          appUrl: APP_URL,
          tokenFile,
        }).pipe(captureLogs);
        yield* syncEngineMcpServer({
          server: recordingServer("userChanged").server,
          enabled: true,
          appUrl: APP_URL,
          tokenFile,
        }).pipe(captureLogs);
        // A failed save whose cause carries the header it was writing.
        const failing: ProviderMcpServer = {
          keep: (transport) =>
            Effect.fail(
              new ServerSettingsError({
                settingsPath: "/settings.json",
                operation: "write-secret",
                cause: new Error(JSON.stringify(transport)),
              }),
            ),
          release: Effect.succeed("unchanged"),
        };
        yield* syncEngineMcpServer({
          server: failing,
          enabled: true,
          appUrl: APP_URL,
          tokenFile,
        }).pipe(captureLogs);

        assert.lengthOf(lines, 3);
        assert.include(lines[0], "context-agent MCP server added");
        assert.include(lines[2], "write-secret");
        for (const line of lines) assert.notInclude(line, FIRST_TOKEN);
      }),
    ).pipe(Effect.provide(layerFiles)),
  );
});
