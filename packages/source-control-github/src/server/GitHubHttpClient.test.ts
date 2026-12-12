import { describe, expect, it } from "@effect/vitest";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- A real server answers the proxied request.
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import { VcsProcessExitError } from "@t3tools/contracts";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";

import * as GitHubHttpClient from "./GitHubHttpClient.ts";

const listen = (server: NodeNet.Server) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<number>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () =>
            resolve((server.address() as NodeNet.AddressInfo).port),
          );
        }),
    ),
    () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );

/** Accepts one no-auth CONNECT per socket, records its target and connects it to `port`. */
function socks5Server(port: () => number, targets: Array<string>) {
  return NodeNet.createServer((socket) => {
    // A `data` event is a stream chunk, so wait until each frame is complete before parsing it.
    let buffered = Buffer.alloc(0);
    let greeted = false;
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (!greeted) {
        // VER NMETHODS METHODS...
        if (buffered.length < 2 || buffered.length < 2 + buffered[1]!) return;
        buffered = buffered.subarray(2 + buffered[1]!);
        greeted = true;
        socket.write(Buffer.from([5, 0]));
      }
      // VER CMD RSV ATYP=domain LEN HOST PORT
      if (buffered.length < 5 || buffered.length < 7 + buffered[4]!) return;
      socket.off("data", onData);
      socket.pause();
      const length = buffered[4]!;
      targets.push(
        `${buffered.subarray(5, 5 + length).toString()}:${buffered.readUInt16BE(5 + length)}`,
      );
      const rest = buffered.subarray(7 + length);
      const upstream = NodeNet.connect(port(), "127.0.0.1", () => {
        if (rest.length > 0) upstream.write(rest);
        socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
        socket.pipe(upstream);
        upstream.pipe(socket);
      });
      upstream.on("error", () => socket.destroy());
    };
    socket.on("data", onData);
    socket.on("error", () => undefined);
  });
}

describe("GitHubHttpClient", () => {
  it.each([
    ["socks5h://localhost:8081", "socks5://localhost:8081"],
    ["proxy.test:3128", "http://proxy.test:3128"],
    ["proxy.test", "http://proxy.test:1080"],
    ["http://user:secret@proxy.test/", "http://user:secret@proxy.test:1080"],
    ["http://proxy.test:80", "http://proxy.test"],
    ["https://proxy.test", "https://proxy.test/"],
    ["socks://proxy.test:1080", null],
  ])("reads git's proxy %j as %j", (configured, expected) => {
    const url = GitHubHttpClient.proxyUrl(configured);
    expect(url === null ? null : url.href.replace(/\/$/u, "")).toEqual(
      expected?.replace(/\/$/u, "") ?? null,
    );
  });

  it.each([
    ["ghe.corp.internal", "ghe.corp.internal", true],
    ["localhost, .corp.internal", "ghe.corp.internal", true],
    ["corp.internal", "GHE.corp.internal", true],
    ["*", "github.com", true],
    ["::1", "[::1]", true],
    ["corp.internal", "notcorp.internal", false],
    ["127.0.0.0/8", "127.0.0.1", true],
    ["fd00::/8", "[fd12::1]", true],
    ["0.0.1", "1.0.0.1", false],
    ["corp.internal", "ghe.corp.internal.", true],
    ["0:0:0:0:0:0:0:1", "[::1]", true],
  ])("NO_PROXY %j sends %j direct: %j", (noProxy, hostname, direct) => {
    expect(GitHubHttpClient.bypassesProxy(noProxy, hostname)).toBe(direct);
  });

  it.live("sends a host's requests through the proxy git uses for that host", () =>
    Effect.gen(function* () {
      const seen: Array<string | undefined> = [];
      const api = NodeHttp.createServer((request, response) => {
        seen.push(request.headers.host);
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ login: "enterprise-user" }));
      });
      const apiPort = yield* listen(api);
      const targets: Array<string> = [];
      const proxyPort = yield* listen(socks5Server(() => apiPort, targets));
      const gitConfigReads: Array<ReadonlyArray<string>> = [];
      const host = TestSourceControlHost.layer({
        process: {
          run: (input) => {
            if (input.command === "gh") {
              return Effect.succeed(TestSourceControlHost.processOutput("\n"));
            }
            gitConfigReads.push(input.args);
            // git exits 1 when no `http.<url>.proxy` matches.
            return input.args.at(-1) === "http://github.acme.test"
              ? Effect.succeed(
                  TestSourceControlHost.processOutput(`socks5h://127.0.0.1:${proxyPort}\n`),
                )
              : Effect.fail(
                  new VcsProcessExitError({
                    operation: "GitHubHttpClient.proxy",
                    command: "git",
                    cwd: "/",
                    exitCode: 1,
                    detail: "",
                  }),
                );
          },
        },
      });

      yield* Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const proxied = yield* client.execute(
          HttpClientRequest.get("http://github.acme.test/api/v3/user"),
        );
        expect(yield* proxied.json).toEqual({ login: "enterprise-user" });
        expect(targets).toEqual(["github.acme.test:80"]);
        expect(seen).toEqual(["github.acme.test"]);

        const direct = yield* client.execute(
          HttpClientRequest.get(`http://127.0.0.1:${apiPort}/user`),
        );
        expect(yield* direct.json).toEqual({ login: "enterprise-user" });
        expect(targets).toEqual(["github.acme.test:80"]);
        // no_proxy outranks NO_PROXY, as in git, and lists 127.0.0.1, so its proxy is never looked up.
        expect(gitConfigReads).toEqual([
          ["config", "--get-urlmatch", "http.proxy", "http://github.acme.test"],
        ]);
      }).pipe(
        Effect.provide(
          GitHubHttpClient.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                host,
                FetchHttpClient.layer,
                ConfigProvider.layer(
                  ConfigProvider.fromEnv({
                    env: { NO_PROXY: "unrelated.test", no_proxy: "127.0.0.0/8" },
                  }),
                ),
              ),
            ),
          ),
        ),
      );
    }).pipe(Effect.scoped),
  );
});
