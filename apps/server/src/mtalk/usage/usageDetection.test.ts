// @effect-diagnostics-next-line nodeBuiltinImport:off -- real loopback listener verifies that discovered keys cannot follow redirects
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  clientRpcRequiredScopes,
  UsageHubAddInput,
  UsageHubDetectInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { FetchHttpClient } from "effect/http";
import * as ServerSettings from "../../serverSettings.ts";
import { makeUsageDetection } from "./usageDetection.ts";

const decodeDetect = Schema.decodeUnknownOption(UsageHubDetectInput);
const decodeAdd = Schema.decodeUnknownOption(UsageHubAddInput);

it.live(
  "detects a loopback hub with a standard key and adds only on request, without returning the key",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({ prefix: "mtalk-detect-" });
      const folder = path.join(home, ".config", "cliproxyapi");
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFileString(path.join(folder, "management-key"), "fixture-key");
      let redirect = false;
      const requests: string[] = [];
      const listener = yield* Effect.acquireRelease(
        Effect.promise(async () => {
          const server = NodeHttp.createServer((request, response) => {
            requests.push(request.url ?? "");
            if (redirect) {
              response.writeHead(302, { Location: "http://192.0.2.1/key-must-not-go-here" });
              response.end();
              return;
            }
            response.setHeader("Content-Type", "application/json");
            if (request.headers.authorization !== "Bearer fixture-key") {
              response.statusCode = 401;
              response.end("{}");
              return;
            }
            response.end(JSON.stringify({ files: [] }));
          });
          await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
          return server;
        }),
        (server) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve, reject) =>
                server.close((error) => (error ? reject(error) : resolve())),
              ),
          ),
      );
      const address = listener.address();
      if (!address || typeof address === "string") throw new Error("No test listener address");
      const api = yield* makeUsageDetection.pipe(
        Effect.provideService(HostProcess.HomeDirectory, home),
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          readFileString: (...args: Parameters<typeof fs.readFileString>) =>
            args[0].startsWith(home) ? fs.readFileString(...args) : Effect.succeed(""),
        }),
      );
      const settings = yield* ServerSettings.ServerSettingsService;
      expect(Object.keys((yield* settings.getSettings).usageLimitSources)).toHaveLength(0);
      const detected = yield* api.detect({ port: address.port });
      expect(detected.hubs).toEqual([
        { port: address.port, url: `http://127.0.0.1:${address.port}`, added: false },
      ]);
      expect(JSON.stringify(detected)).not.toContain("fixture-key");
      expect(Object.keys((yield* settings.getSettings).usageLimitSources)).toHaveLength(0);
      const added = yield* api.addDetected({ port: address.port });
      expect(added.hubs[0]?.added).toBe(true);
      yield* api.addDetected({ port: address.port });
      expect(Object.keys((yield* settings.getSettings).usageLimitSources)).toHaveLength(1);
      redirect = true;
      expect((yield* api.detect({ port: address.port })).hubs).toEqual([]);
      expect(requests.every((url) => url === "/v0/management/auth-files")).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide([NodeServices.layer, FetchHttpClient.layer, ServerSettings.layerTest()]),
    ),
);

it("accepts only a port, never an address or key-file path, and guards both management scopes", () => {
  for (const port of ["8317", "http://127.0.0.1:8317", "192.0.2.1:8317", -1, 0, 65536, 1.5]) {
    expect(decodeDetect({ port })._tag).toBe("None");
    expect(decodeAdd({ port })._tag).toBe("None");
  }
  expect(clientRpcRequiredScopes(WS_METHODS.mtalkUsageAddDetected, undefined)).toEqual([
    "settings:write",
    "providers:manage",
  ]);
});
