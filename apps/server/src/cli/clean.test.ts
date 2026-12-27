import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import { expect, it } from "@effect/vitest";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { runCliWith } from "../binCli.ts";

it.live(
  "routes filters and confirmed cleanups to the online service, rejecting unconfirmed or mixed targets",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "akcode-clean-" });
      const requests: Array<{ tag: string; payload: unknown }> = [];
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeWS.WebSocketServer>((resolve, reject) => {
              const ws: NodeWS.WebSocketServer = new NodeWS.WebSocketServer(
                { port: 0, host: "127.0.0.1" },
                () => resolve(ws),
              );
              ws.once("error", reject);
            }),
        ),
        (ws) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                for (const client of ws.clients) client.terminate();
                ws.close(() => resolve());
              }),
          ),
      );
      server.on("connection", (socket) =>
        socket.on("message", (data) => {
          const request = JSON.parse(data.toString()) as {
            _tag: string;
            tag: string;
            payload: unknown;
            id: string;
          };
          if (request._tag !== "Request") return;
          requests.push(request);
          const value =
            request.tag === WS_METHODS.serverScanBuildArtifacts
              ? { entries: [], totalBytes: 0, scannedRoots: [], skippedCount: 0, truncated: false }
              : request.tag === WS_METHODS.serverScanHostDevCaches
                ? { entries: [], partial: false }
                : request.tag === WS_METHODS.serverCleanHostDevCaches
                  ? { deletedIds: [], failed: [] }
                  : { deletedPaths: [], reclaimedBytes: 0, failed: [] };
          socket.send(
            JSON.stringify({
              _tag: "Exit",
              requestId: request.id,
              exit: { _tag: "Success", value },
            }),
          );
        }),
      );
      const address = server.address();
      if (!address || typeof address === "string") return yield* Effect.die("Expected a TCP port");
      yield* persistServerRuntimeState({
        path: baseDir + "/userdata/server-runtime.json",
        state: yield* makePersistedServerRuntimeState({
          config: { host: "127.0.0.1", devUrl: undefined },
          port: address.port,
        }),
      });
      const run = (args: string[]) =>
        runCliWith(["clean", ...args, "--base-dir", baseDir, "--json"]);
      expect(yield* Effect.isFailure(run(["run", "--id", "cache:npm-cache"]))).toBe(true);
      expect(
        yield* Effect.isFailure(
          run(["run", "--yes", "--id", "cache:npm-cache", "--path", "/app/build"]),
        ),
      ).toBe(true);
      expect(yield* Effect.isFailure(run(["run", "--yes"]))).toBe(true);
      yield* run(["scan", "--artifacts", "--profile", "node", "--profile", "aosp"]);
      yield* run(["scan", "--artifacts"]);
      yield* run(["scan", "--caches", "--category", "docker"]);
      yield* run(["run", "--id", "cache:npm-cache", "--id", "cache:go-build", "--yes"]);
      yield* run(["run", "--path", "/app/build", "--permanent", "--yes"]);
      expect(requests).toMatchObject([
        { tag: "server.scanBuildArtifacts", payload: { profiles: ["node", "aosp"] } },
        {
          tag: "server.scanBuildArtifacts",
          payload: { profiles: ["node", "flutter", "rust", "android", "aosp", "python"] },
        },
        { tag: "server.scanHostDevCaches", payload: { category: "docker" } },
        {
          tag: "server.cleanHostDevCaches",
          payload: { ids: ["cache:npm-cache", "cache:go-build"], mode: "trash" },
        },
        {
          tag: "server.cleanBuildArtifacts",
          payload: { paths: ["/app/build"], mode: "permanent" },
        },
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          NodeCrypto.layer,
          NetService.layer,
          FetchHttpClient.layer,
        ),
      ),
    ),
);
