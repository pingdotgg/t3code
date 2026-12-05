import { UsageListenerOwnership } from "./listenerOwnership.ts";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- real loopback listeners verify credentials and redirects at the network boundary
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  clientRpcRequiredScopes,
  requiredScopesForServerSettingsPatch,
  UsageLimitSourceId,
  UsageHubAddInput,
  UsageHubDetectInput,
  WS_METHODS,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Queue from "effect/Queue";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as ServerSettings from "../../serverSettings.ts";
import { makeUsageDetection, UsageHubScanPorts } from "./usageDetection.ts";

const decodeDetect = Schema.decodeUnknownOption(UsageHubDetectInput);
const decodeAdd = Schema.decodeUnknownOption(UsageHubAddInput);
const listener = (handler: NodeHttp.RequestListener) =>
  Effect.acquireRelease(
    Effect.promise(async () => {
      const server = NodeHttp.createServer(handler);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No fixture listener address");
      return { server, port: address.port };
    }),
    ({ server }) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve, reject) =>
            server.close((error) => (error ? reject(error) : resolve())),
          ),
      ),
  );

const fixture = (
  owners: (port: number) => Effect.Effect<readonly number[] | undefined> = () =>
    Effect.succeed([1000]),
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "mtalk-detect-" });
    const folder = path.join(home, ".config", "cliproxyapi");
    yield* fs.makeDirectory(folder, { recursive: true });
    yield* fs.writeFileString(path.join(folder, "claude-management-key"), "first-key");
    yield* fs.writeFileString(path.join(folder, "management-key"), "second-key");
    return makeUsageDetection.pipe(
      Effect.provideService(UsageListenerOwnership, { owners }),
      Effect.provideService(HostProcess.UserId, 1000),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(FileSystem.FileSystem, {
        ...fs,
        readFileString: (...args: Parameters<typeof fs.readFileString>) =>
          args[0].startsWith(home) ? fs.readFileString(...args) : Effect.succeed(""),
      }),
    );
  });
function challenge(response: NodeHttp.ServerResponse) {
  response.setHeader("X-CPA-Version", "8.0.61");
  response.setHeader("Content-Type", "application/json");
  response.statusCode = 401;
  response.end(JSON.stringify({ error: "missing management key" }));
}

it.live(
  "fingerprints hubs before sending keys, stops at accepted keys, labels and adds only on request",
  () =>
    Effect.gen(function* () {
      const auth: string[][] = [[], []];
      const hubs = yield* Effect.forEach(["claude", "codex"], (provider, index) =>
        listener((request, response) => {
          if (!request.headers.authorization) {
            challenge(response);
            return;
          }
          auth[index]!.push(request.headers.authorization);
          response.setHeader("Content-Type", "application/json");
          if (
            request.headers.authorization !== `Bearer ${index === 0 ? "first-key" : "second-key"}`
          ) {
            response.statusCode = 401;
            response.end("{}");
            return;
          }
          response.end(JSON.stringify({ files: [{ provider }] }));
        }),
      );
      const make = yield* fixture();
      const api = yield* make.pipe(
        Effect.provideService(
          UsageHubScanPorts,
          hubs.map((hub) => hub.port),
        ),
      );
      const settings = yield* ServerSettings.ServerSettingsService;
      const detected = yield* api.detect({});
      expect(auth[0]).toEqual(["Bearer first-key"]);
      expect(auth[1]?.at(-1)).toBe("Bearer second-key");
      expect(auth[1]!.length).toBeLessThanOrEqual(2);
      expect(detected.hubs.map((hub) => hub.label).toSorted()).toEqual(["Claude hub", "Codex hub"]);
      expect(JSON.stringify(detected)).not.toContain("first-key");
      expect(Object.keys((yield* settings.getSettings).usageLimitSources)).toHaveLength(0);
      yield* api.addDetected({ port: hubs[0]!.port });
      expect(auth[0]).toEqual(["Bearer first-key", "Bearer first-key"]);
      const saved = Object.values((yield* settings.getSettings).usageLimitSources);
      expect(saved).toHaveLength(1);
      expect(saved[0]?.label).toBe("Claude hub");
      const savedEntries = (yield* settings.getSettings).usageLimitSources;
      const firstId = UsageLimitSourceId.make(Object.keys(savedEntries)[0]!);
      yield* settings.updateSettings({
        usageLimitSources: {
          [firstId]: {
            ...savedEntries[firstId]!,
            url: `http://localhost:${hubs[0]!.port}/management.html`,
          },
        },
      });
      const added = yield* api.addDetected({ port: hubs[0]!.port });
      expect(added.hubs[0]?.added).toBe(true);
      expect(Object.keys((yield* settings.getSettings).usageLimitSources)).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, ServerSettings.layerTest()])),
);

it.live("detects both hubs when they share one management key", () =>
  Effect.gen(function* () {
    const auth: string[][] = [[], []];
    const hubs = yield* Effect.forEach([0, 1], (index) =>
      listener((request, response) => {
        if (!request.headers.authorization) {
          challenge(response);
          return;
        }
        auth[index]!.push(request.headers.authorization);
        response.setHeader("Content-Type", "application/json");
        if (request.headers.authorization !== "Bearer first-key") {
          response.statusCode = 401;
          response.end("{}");
          return;
        }
        response.end('{"files":[]}');
      }),
    );
    const make = yield* fixture();
    const api = yield* make.pipe(
      Effect.provideService(
        UsageHubScanPorts,
        hubs.map((hub) => hub.port),
      ),
    );
    expect((yield* api.detect({})).hubs).toHaveLength(2);
    expect(
      auth.every((attempts) => attempts.at(-1) === "Bearer first-key" && attempts.length <= 2),
    ).toBe(true);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, ServerSettings.layerTest()])),
);

it.live.each([
  { name: "another user's listener", owners: () => Effect.succeed([2000]) },
  { name: "mixed listener owners", owners: () => Effect.succeed([1000, 2000]) },
  { name: "unknown listener ownership", owners: () => Effect.undefined },
  { name: "a failed ownership probe", owners: () => Effect.die(new Error("probe failed")) },
] as const)("sends no Authorization to $name", ({ owners }) =>
  Effect.gen(function* () {
    const headers: (string | undefined)[] = [];
    const hub = yield* listener((request, response) => {
      headers.push(request.headers.authorization);
      challenge(response);
    });
    const api = yield* yield* fixture(owners);
    const result = yield* api.detect({ port: hub.port });
    expect(result.hubs).toEqual([]);
    expect(result.ownershipUnverifiedPorts).toEqual([hub.port]);
    const add = yield* api.addDetected({ port: hub.port }).pipe(Effect.result);
    expect(add._tag).toBe("Failure");
    if (add._tag === "Failure")
      expect(add.failure).toMatchObject({ reason: "ownership-unverified", port: hub.port });
    expect(headers.every((header) => header === undefined)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, ServerSettings.layerTest()])),
);

it.live("sends no key to a non-hub and preserves the specific add error", () =>
  Effect.gen(function* () {
    const headers: (string | undefined)[] = [];
    const nonHub = yield* listener((request, response) => {
      headers.push(request.headers.authorization);
      response.setHeader("Content-Type", "application/json");
      response.end('{"files":[]}');
    });
    const api = yield* yield* fixture();
    expect((yield* api.detect({ port: nonHub.port })).hubs).toEqual([]);
    const result = yield* api.addDetected({ port: nonHub.port }).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure")
      expect(result.failure.message).toBe(
        "No local hub with a standard management key was found on that port.",
      );
    expect(headers).toEqual([undefined, undefined]);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, ServerSettings.layerTest()])),
);

it.live("never follows an authenticated redirect to another local listener", () =>
  Effect.gen(function* () {
    const received: string[] = [];
    const target = yield* listener((request, response) => {
      received.push(request.url ?? "");
      response.setHeader("Content-Type", "application/json");
      response.end('{"files":[]}');
    });
    const hub = yield* listener((request, response) => {
      if (!request.headers.authorization) {
        challenge(response);
        return;
      }
      response.writeHead(302, { Location: `http://127.0.0.1:${target.port}/stolen` });
      response.end();
    });
    const api = yield* yield* fixture();
    expect((yield* api.detect({ port: hub.port })).hubs).toEqual([]);
    expect(received).toEqual([]);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, ServerSettings.layerTest()])),
);

it("rejects non-port inputs and requires both management scopes for discovery, adding, and the own-agy settings patch", () => {
  for (const port of ["8317", "http://127.0.0.1:8317", "192.0.2.1:8317", -1, 0, 65536, 1.5]) {
    expect(decodeDetect({ port })._tag).toBe("None");
    expect(decodeAdd({ port })._tag).toBe("None");
  }
  for (const method of [WS_METHODS.mtalkUsageDetect, WS_METHODS.mtalkUsageAddDetected])
    expect(clientRpcRequiredScopes(method, undefined)).toEqual([
      "settings:write",
      "providers:manage",
    ]);
  for (const value of [false, true])
    expect(
      new Set(requiredScopesForServerSettingsPatch({ mtalkUsageOwnAgySignIn: value })),
    ).toEqual(new Set(["settings:write", "providers:manage"]));
});

it.live(
  "the real darwin/linux probe finds this test process as owner of its own loopback listener",
  () =>
    Effect.gen(function* () {
      const hub = yield* listener((_request, response) => response.end());
      const probe = yield* UsageListenerOwnership;
      const uid = yield* HostProcess.UserId;
      const platform = yield* HostProcess.Platform;
      const owners = yield* probe.owners(hub.port);
      if (platform === "darwin" || platform === "linux") expect(owners).toEqual([uid]);
      else expect(owners).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("starts both default-port ownership probes before either completes", () =>
  Effect.gen(function* () {
    const started = yield* Queue.unbounded<number>();
    const release = yield* Deferred.make<void>();
    const hubs = yield* Effect.forEach([0, 1], () =>
      listener((request, response) => {
        if (!request.headers.authorization) {
          challenge(response);
          return;
        }
        response.setHeader("Content-Type", "application/json");
        response.end('{"files":[]}');
      }),
    );
    const make = yield* fixture((port) =>
      Queue.offer(started, port).pipe(Effect.andThen(Deferred.await(release)), Effect.as([1000])),
    );
    const api = yield* make.pipe(
      Effect.provideService(
        UsageHubScanPorts,
        hubs.map((hub) => hub.port),
      ),
    );
    const scan = yield* api.detect({}).pipe(Effect.forkScoped);
    const ports = [yield* Queue.take(started), yield* Queue.take(started)];
    expect(new Set(ports)).toEqual(new Set(hubs.map((hub) => hub.port)));
    yield* Deferred.succeed(release, undefined);
    expect((yield* Fiber.join(scan)).hubs).toHaveLength(2);
  }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, ServerSettings.layerTest()])),
);
