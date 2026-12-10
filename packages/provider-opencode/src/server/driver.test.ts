// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  ProviderAuthState,
  ProviderInstanceId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts";
import type { OpenCodeSettings } from "../settings.ts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderMaintenance from "@t3tools/provider-core/server/maintenanceResolver";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import { OpenCodeManagedBinary } from "./OpenCodeManagedBinary.ts";
import { OpenCodeDriver, openCodeUpdateFor } from "./driver.ts";
import {
  OPENCODE_2_RESPONSES,
  OPENCODE_2_WORKSPACE_RESPONSES,
  replayOpenCodeServer,
} from "./probeResponses.fixture.ts";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

const decodeProviderAuthState = Schema.decodeEffect(ProviderAuthState);
const serverStarts: Array<string> = [];
const reachedServer = (operation: string) =>
  Effect.sync(() => serverStarts.push(operation)).pipe(
    Effect.andThen(
      Effect.fail(
        new OpenCodeRuntime.OpenCodeRuntimeError({
          operation,
          detail: "reached a 1.x server path",
        }),
      ),
    ),
  );
const openCode2Runtime = {
  runOpenCodeCommand: () => Effect.succeed({ stdout: "opencode v2.0.18\n", stderr: "", code: 0 }),
  startOpenCodeServerProcess: () => reachedServer("start"),
  connectToOpenCodeServer: () => reachedServer("connect"),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

const layer = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  TestProviderHost.layer(),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, openCode2Runtime),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const create = (config: Partial<OpenCodeSettings>, http: HttpClient.HttpClient, enabled = true) =>
  OpenCodeDriver.create({
    instanceId: ProviderInstanceId.make("opencode-test"),
    displayName: undefined,
    environment: [],
    enabled,
    usageAccess: Effect.succeed(true),
    config: { ...OpenCodeDriver.defaultConfig(), ...config },
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));

const noHttp = HttpClient.make(() => Effect.die("A local binary must not be probed over HTTP"));

const openCode2Project = "/work/project-with-config";
const openCode2Model = (providerID: string, id: string, name: string) => ({
  id,
  modelID: id,
  providerID,
  name,
  package: "@opencode/ai/providers/openai-compatible",
  settings: {},
  compatibility: {},
  capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [],
  time: { released: 1789516800000 },
  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
  status: "active",
  enabled: true,
  limit: { context: 1000000, output: 65536 },
});
// Serves one machine catalog everywhere plus extra models for the project directory.
const makeOpenCode2ProjectInstance = (
  projectCatalog: "listed" | "models-unavailable" | "providers-unavailable",
) =>
  Effect.gen(function* () {
    const machineModels = [openCode2Model("opencode", "big-pickle", "Big Pickle")];
    const projectModels = [
      ...machineModels,
      openCode2Model("uni", "medium-gpt", "Medium GPT"),
      openCode2Model("uni", "large-gpt", "Large GPT"),
    ];
    const replay = replayOpenCodeServer(
      { ...OPENCODE_2_RESPONSES, ...OPENCODE_2_WORKSPACE_RESPONSES },
      "secret",
    );
    const server = HttpClient.make((request) => {
      const pathname = new URL(request.url).pathname;
      if (pathname !== "/api/model" && pathname !== "/api/provider") {
        return replay.execute(request);
      }
      const directory = Option.getOrUndefined(
        UrlParams.getFirst(request.urlParams, "location[directory]"),
      );
      const isProject = directory === openCode2Project;
      const data = pathname === "/api/provider" ? [] : isProject ? projectModels : machineModels;
      const unavailable =
        isProject &&
        ((pathname === "/api/model" && projectCatalog === "models-unavailable") ||
          (pathname === "/api/provider" && projectCatalog === "providers-unavailable"));
      return Effect.succeed(
        HttpClientResponse.fromWeb(
          request,
          // An external server without a requested location answers for its own default.
          new Response(
            JSON.stringify({ location: { directory: directory ?? "/srv/remote" }, data }),
            {
              status: unavailable ? 503 : 200,
              headers: { "content-type": "application/json" },
            },
          ),
        ),
      );
    });
    const instance = yield* create(
      { serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
      server,
    );
    const ready = yield* instance.snapshot.streamChanges.pipe(
      Stream.filter((snapshot) => snapshot.status === "ready"),
      Stream.take(1),
      Stream.runCollect,
      Effect.forkChild,
    );
    yield* TestClock.adjust("5 seconds");
    yield* Fiber.join(ready);
    // Catalog reads repeat until two agree, so let them settle on the test clock.
    return (cwd: string) =>
      Effect.gen(function* () {
        const read = yield* Effect.forkChild(instance.snapshotForCwd!(cwd));
        yield* TestClock.adjust("5 seconds");
        return yield* Fiber.join(read);
      });
  });

it.layer(layer)("OpenCodeDriver runtime selection", (it) => {
  it.effect("never starts a 1.x server for an OpenCode 2 instance", () =>
    Effect.gen(function* () {
      serverStarts.length = 0;
      const host = yield* ProviderHost.ProviderHost;
      const instance = yield* create({}, noHttp).pipe(
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          awaitServerReady: Effect.never,
        }),
      );
      yield* Effect.flip(
        instance.textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "hello",
          modelSelection: { instanceId: instance.instanceId, model: "opencode/big-pickle" },
        }),
      );
      assert.deepStrictEqual(serverStarts, ["start"]);
    }),
  );

  it.effect.each(["1.18.32", "opencode v2.2.4", "opencode v2.2.5"])(
    "advertises native goal support only for supported OpenCode versions: %s",
    (version) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-goal-capability-" });
        const binaryPath = NodePath.join(
          root,
          "lib",
          "node_modules",
          "@opencode",
          "cli",
          "bin",
          "opencode",
        );
        yield* fs.makeDirectory(NodePath.dirname(binaryPath), { recursive: true });
        yield* fs.writeFileString(binaryPath, "");
        const instance = yield* create({ binaryPath }, noHttp).pipe(
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
            ...openCode2Runtime,
            runOpenCodeCommand: () => Effect.succeed({ stdout: version, stderr: "", code: 0 }),
          }),
        );
        yield* instance.snapshot.resolveMaintenance({ fresh: true });
        const capabilities = yield* instance.orchestrationAdapter.getCapabilities();
        assert.equal(
          capabilities.turns.supportsNativeGoals === true,
          version.endsWith("2.2.5") || version.endsWith("2.2.6"),
        );
      }),
  );

  it.effect("caches a cold OpenCode 2 directory's skills only after its scan ends", () =>
    Effect.gen(function* () {
      // OpenCode 2.2.7: touching a location lists it as loaded with built-in commands and skills
      // at once, while provider.list waits for the scan that adds the project's skills.
      const scanEnded = yield* Deferred.make<void>();
      const builtinSkills = JSON.stringify({
        location: { directory: "/work" },
        data: (
          JSON.parse(OPENCODE_2_WORKSPACE_RESPONSES["/api/skill"].body).data as Array<{
            id: string;
          }>
        ).filter((skill) => skill.id !== "plum"),
      });
      const http = HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        const json = (body: string) =>
          Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(JSON.parse(body))));
        const afterScan = (body: string) =>
          Deferred.await(scanEnded).pipe(Effect.andThen(json(body)));
        switch (path) {
          case "/api/info":
            return json(
              JSON.stringify({
                ...JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body),
                version: "2.2.7",
              }),
            );
          case "/api/event":
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(new ReadableStream(), {
                  headers: { "content-type": "text/event-stream" },
                }),
              ),
            );
          case "/api/debug/location":
            return json('[{"directory":"/work"}]');
          case "/api/provider":
          case "/api/model":
            return afterScan('{"location":{"directory":"/work"},"data":[]}');
          case "/api/command":
            return json(OPENCODE_2_WORKSPACE_RESPONSES["/api/command"].body);
          case "/api/skill":
            return Deferred.isDone(scanEnded).pipe(
              Effect.flatMap((done) =>
                json(done ? OPENCODE_2_WORKSPACE_RESPONSES["/api/skill"].body : builtinSkills),
              ),
            );
          default:
            return Effect.die(`Unexpected request: ${path}`);
        }
      });
      const instance = yield* create({ serverUrl: "http://127.0.0.1:4096" }, http);

      const snapshot = yield* instance.snapshotForCwd!("/work").pipe(Effect.forkChild);
      yield* TestClock.adjust("1 second");
      yield* Deferred.succeed(scanEnded, undefined);
      yield* TestClock.adjust("30 seconds");
      const { skills } = yield* Fiber.join(snapshot);
      assert.include(
        skills.map((skill) => skill.name),
        "plum",
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each(["probe", "error", "empty"] as const)(
    "recovers discovery without a manual refresh after %s",
    (initialCatalog) =>
      Effect.gen(function* () {
        const releaseCatalog = yield* Deferred.make<void>();
        const discoveryLogs: Array<Record<string, unknown>> = [];
        const logger = Logger.make(({ message, fiber }) => {
          if (Array.isArray(message) && message.includes("OpenCode discovery failed")) {
            discoveryLogs.push({ ...fiber.getRef(References.CurrentLogAnnotations) });
          }
        });
        let catalogAvailable = false;
        let modelReads = 0;
        const replies = {
          ...OPENCODE_2_RESPONSES,
          "/api/credential": {
            status: 200,
            contentType: "application/json",
            body: '{"data":[]}',
          },
          "/api/integration": {
            status: 200,
            contentType: "application/json",
            body: '{"location":{"directory":"/work"},"data":[]}',
          },
          "/api/provider": {
            status: 200,
            contentType: "application/json",
            body: '{"location":{"directory":"/work"},"data":[]}',
          },
          "/api/model": {
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              location: { directory: "/work" },
              data: [
                {
                  id: "big-pickle",
                  modelID: "big-pickle",
                  providerID: "opencode",
                  name: "Big Pickle",
                  package: "@opencode/ai/providers/openai-compatible",
                  settings: {},
                  compatibility: {},
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  variants: [],
                  time: { released: 1789516800000 },
                  cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
                  status: "active",
                  enabled: true,
                  limit: { context: 1000000, output: 65536 },
                },
              ],
            }),
          },
        };
        const replay = replayOpenCodeServer(replies, "secret");
        const server = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (initialCatalog === "probe" && !catalogAvailable) {
              yield* Deferred.await(releaseCatalog);
              return HttpClientResponse.fromWeb(
                request,
                new Response('{"_tag":"InternalServerError","message":"server starting"}', {
                  status: 503,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (new URL(request.url).pathname === "/api/model") {
              modelReads += 1;
              yield* Deferred.await(releaseCatalog);
              if (!catalogAvailable) {
                return HttpClientResponse.fromWeb(
                  request,
                  new Response(
                    initialCatalog === "error"
                      ? '{"_tag":"InternalServerError","message":"catalog unavailable"}'
                      : '{"location":{"directory":"/work"},"data":[]}',
                    {
                      status: initialCatalog === "error" ? 500 : 200,
                      headers: { "content-type": "application/json" },
                    },
                  ),
                );
              }
            }
            return yield* replay.execute(request);
          }),
        );
        const instance = yield* create(
          { serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
          server,
        ).pipe(Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
        const initial = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter(
            (snapshot) =>
              snapshot.installed &&
              snapshot.status === (initialCatalog === "empty" ? "warning" : "error"),
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseCatalog, undefined);
        yield* TestClock.adjust("5 seconds");
        const [failed] = Array.from(yield* Fiber.join(initial));
        assert.strictEqual(failed?.auth.status, "unknown");
        assert.deepStrictEqual(failed?.models, []);
        if (initialCatalog === "probe") assert.strictEqual(failed?.version, null);
        assert.strictEqual(discoveryLogs.length, 1);
        assert.strictEqual(discoveryLogs[0]?.providerInstanceId, "opencode-test");
        assert.strictEqual(discoveryLogs[0]?.serverMode, "external");
        assert.strictEqual(
          discoveryLogs[0]?.phase,
          initialCatalog === "probe" ? "version" : "models",
        );

        catalogAvailable = true;
        const recovered = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.status === "ready"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* TestClock.adjust("5 minutes");
        assert.strictEqual((yield* instance.snapshot.getSnapshot).status, "ready");
        const [ready] = Array.from(yield* Fiber.join(recovered));
        assert.strictEqual(ready?.auth.status, "authenticated");
        assert.deepStrictEqual(
          ready?.models.map((model) => model.slug),
          ["opencode/big-pickle"],
        );

        const readsAfterRecovery = modelReads;
        yield* TestClock.adjust("15 minutes");
        assert.strictEqual(modelReads, readsAfterRecovery);
        assert.strictEqual(discoveryLogs.length, 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("lists a project's own opencode.jsonc models in that project's snapshot", () =>
    Effect.gen(function* () {
      const snapshotFor = yield* makeOpenCode2ProjectInstance("listed");

      const projectSnapshot = yield* snapshotFor(openCode2Project);
      assert.deepStrictEqual(projectSnapshot.models.map((entry) => entry.slug).toSorted(), [
        "opencode/big-pickle",
        "uni/large-gpt",
        "uni/medium-gpt",
      ]);
      const otherSnapshot = yield* snapshotFor("/work/other-project");
      assert.deepStrictEqual(
        otherSnapshot.models.map((entry) => entry.slug),
        ["opencode/big-pickle"],
      );
      assert.strictEqual(otherSnapshot.workspaceModels, undefined);
      assert.strictEqual(otherSnapshot.workspaceModelsPending, undefined);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each([{ name: "reads no Go key before usage access is allowed", usageAccess: false }])(
    "$name when the local server has no Console workspace",
    ({ usageAccess }) =>
      Effect.gen(function* () {
        let goUsageReads = 0;
        const usageStarted = yield* Deferred.make<void>();
        const server = HttpClient.make((request) => {
          if (request.url === "https://opencode.ai/zen/go/v1/usage") {
            goUsageReads += 1;
            assert.strictEqual(request.headers.authorization, "Bearer test-go-key");
            const window = { percent: 10, resetsAt: "2026-11-01T00:00:00.000Z" };
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({ usage: { rolling: window, weekly: window, monthly: window } }),
              ),
            );
          }
          const path = new URL(request.url).pathname;
          if (path === "/api/experimental/usage/limits") {
            const response = HttpClientResponse.fromWeb(
              request,
              Response.json({ location: { directory: "/work" }, data: null }),
            );
            return Deferred.succeed(usageStarted, undefined).pipe(Effect.as(response));
          }
          const body =
            path === "/api/info"
              ? JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body)
              : { location: { directory: "/work" }, data: [] };
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
        });
        const runtime = {
          ...openCode2Runtime,
          startOpenCodeServerProcess: ({
            verify,
          }: Parameters<
            OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
          >[0]) =>
            Effect.gen(function* () {
              const url = "http://127.0.0.1:4096";
              const version = verify ? yield* verify(url) : "2.0.18";
              return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
            }),
        };
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-go-key-only"),
          usageAccess: Effect.succeed(usageAccess),
          displayName: undefined,
          environment: [
            {
              name: "OPENCODE_AUTH_CONTENT",
              sensitive: true,
              value: JSON.stringify({ "opencode-go": { type: "api", key: "test-go-key" } }),
            },
            { name: "OPENCODE_API_KEY", sensitive: true, value: "" },
          ],
          enabled: true,
          config: OpenCodeDriver.defaultConfig(),
        }).pipe(
          Effect.provide(TestProviderHost.layer()),
          Effect.provideService(HttpClient.HttpClient, server),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
        );
        const initial = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((entry) => entry.usageLimits !== undefined),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Deferred.await(usageStarted);
        yield* TestClock.adjust("5 seconds");
        const [snapshot] = Array.from(yield* Fiber.join(initial));
        assert.strictEqual(snapshot?.usageLimits?.unavailable, undefined);
        if (!usageAccess) {
          assert.strictEqual(snapshot?.usageLimits?.needsUsageAccess, true);
          assert.strictEqual(goUsageReads, 0);
          return;
        }
        assert.deepStrictEqual(
          snapshot?.usageLimits?.windows.map((window) => window.kind),
          ["session", "weekly", "monthly"],
        );
        assert.strictEqual(goUsageReads, 1);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "reads OpenCode 2 workspace usage limits when cold version probe plus server startup exceed 10 seconds",
    () =>
      Effect.gen(function* () {
        let serverStartsCount = 0;
        const meter = { percent: 12, limited: false, resetsAt: Date.parse("2026-12-07T00:00:00Z") };
        const server = HttpClient.make((request) => {
          const path = new URL(request.url).pathname;
          if (path === "/api/experimental/usage/limits") {
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json({
                  location: { directory: "/work" },
                  data: {
                    workspace: {
                      id: "ws_cold",
                      name: "Workspace",
                      usageURL: "https://opencode.ai/console",
                    },
                    go: { rolling: meter, weekly: meter, monthly: meter },
                    budgets: [],
                  },
                }),
              ),
            );
          }
          const body =
            path === "/api/info"
              ? JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body)
              : { location: { directory: "/work" }, data: [] };
          return Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
        });
        const slowColdRuntime = {
          ...openCode2Runtime,
          runOpenCodeCommand: () =>
            Effect.sleep("8 seconds").pipe(
              Effect.as({ stdout: "opencode v2.4.5\n", stderr: "", code: 0 }),
            ),
          startOpenCodeServerProcess: ({
            verify,
          }: Parameters<
            OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]
          >[0]) =>
            Effect.gen(function* () {
              serverStartsCount += 1;
              yield* Effect.sleep("4 seconds");
              const url = "http://127.0.0.1:4096";
              const version = verify ? yield* verify(url) : "2.4.5";
              return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
            }),
        };
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-cold-start-usage"),
          usageAccess: Effect.succeed(true),
          displayName: undefined,
          environment: [],
          enabled: true,
          config: OpenCodeDriver.defaultConfig(),
        }).pipe(
          Effect.provide(TestProviderHost.layer()),
          Effect.provideService(HttpClient.HttpClient, server),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, slowColdRuntime),
        );
        const initial = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((entry) => entry.usageLimits !== undefined),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* TestClock.adjust("8 seconds");
        yield* TestClock.adjust("4 seconds");
        yield* TestClock.adjust("6 seconds");
        const [snapshot] = Array.from(yield* Fiber.join(initial));
        assert.strictEqual(serverStartsCount, 1);
        assert.strictEqual(snapshot?.usageLimits?.unavailable, undefined);
        assert.deepStrictEqual(
          snapshot?.usageLimits?.windows.map((window) => window.kind),
          ["session", "weekly", "monthly"],
        );
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect(
    "keeps configured CLI for maintenance on loopback serverUrl when managed binary exists",
    () =>
      Effect.gen(function* () {
        let managedLookups = 0;
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-loopback-maintenance"),
          displayName: undefined,
          environment: [{ name: "PATH", value: "", sensitive: false }],
          enabled: true,
          config: {
            ...OpenCodeDriver.defaultConfig(),
            serverUrl: "http://127.0.0.1:4096",
            serverPassword: "secret",
          },
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret"),
          ),
          Effect.provideService(OpenCodeManagedBinary, {
            canInstall: true,
            resolveBinaryPath: Effect.sync(() => {
              managedLookups += 1;
              return "/managed/2.4.6/bin/opencode";
            }),
          }),
        );
        yield* instance.snapshot.resolveMaintenance({ fresh: true });
        assert.strictEqual(managedLookups, 0);
      }).pipe(Effect.scoped),
  );

  it.effect("binds OpenCode 2 auth credentials by shared server URL or local database path", () =>
    Effect.gen(function* () {
      const makeDisabled = (
        id: string,
        config: Partial<OpenCodeSettings>,
        environment: ReadonlyArray<{
          readonly name: string;
          readonly value: string;
          readonly sensitive: boolean;
        }> = [],
      ) =>
        OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make(id),
          displayName: undefined,
          environment,
          enabled: false,
          config: { ...OpenCodeDriver.defaultConfig(), ...config },
        }).pipe(Effect.provideService(HttpClient.HttpClient, noHttp));

      const remoteA = yield* makeDisabled("opencode-remote-a", {
        serverUrl: "http://127.0.0.1:4096",
      });
      const remoteB = yield* makeDisabled("opencode-remote-b", {
        serverUrl: "http://127.0.0.1:4096/",
      });
      assert.deepStrictEqual(remoteA.auth?.credentialBinding, {
        owner: "provider",
        key: "opencode:server:http://127.0.0.1:4096",
      });
      assert.deepStrictEqual(remoteA.auth?.credentialBinding, remoteB.auth?.credentialBinding);

      const localA = yield* makeDisabled("opencode-local-a", {}, [
        { name: "XDG_DATA_HOME", value: "/tmp/opencode-data-a", sensitive: false },
      ]);
      const localB = yield* makeDisabled("opencode-local-b", {}, [
        { name: "XDG_DATA_HOME", value: "/tmp/opencode-data-a", sensitive: false },
      ]);
      const localC = yield* makeDisabled("opencode-local-c", {}, [
        { name: "XDG_DATA_HOME", value: "/tmp/opencode-data-c", sensitive: false },
      ]);
      assert.deepStrictEqual(localA.auth?.credentialBinding, localB.auth?.credentialBinding);
      assert.notDeepEqual(localA.auth?.credentialBinding, localC.auth?.credentialBinding);
    }).pipe(Effect.scoped),
  );

  it.effect("invalidates cached maintenance when managed binary path changes", () =>
    Effect.gen(function* () {
      let currentManagedPath: string | null = null;
      const fs = yield* FileSystem.FileSystem;
      const dataHome = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-maint-data-" });
      const host = yield* ProviderHost.ProviderHost;
      const instance = yield* OpenCodeDriver.create({
        instanceId: ProviderInstanceId.make("opencode-managed-maintenance-invalidation"),
        displayName: undefined,
        environment: [
          { name: "PATH", value: "", sensitive: false },
          { name: "XDG_DATA_HOME", value: dataHome, sensitive: false },
        ],
        enabled: true,
        config: OpenCodeDriver.defaultConfig(),
      }).pipe(
        Effect.provideService(ProviderHost.ProviderHost, {
          ...host,
          awaitServerReady: Effect.never,
        }),
        Effect.provideService(HttpClient.HttpClient, noHttp),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
          ...openCode2Runtime,
          runOpenCodeCommand: ({ binaryPath }) =>
            binaryPath === "/managed/2.4.5/bin/opencode"
              ? Effect.succeed({ stdout: "opencode v2.4.5\n", stderr: "", code: 0 })
              : Effect.fail(
                  new OpenCodeRuntime.OpenCodeRuntimeError({
                    operation: "version",
                    detail: "ENOENT",
                  }),
                ),
        }),
        Effect.provideService(OpenCodeManagedBinary, {
          canInstall: true,
          resolveBinaryPath: Effect.sync(() => currentManagedPath),
        }),
      );

      const beforeInstall = yield* instance.snapshot.resolveMaintenance();
      assert.strictEqual(beforeInstall.installPath, undefined);
      assert.strictEqual(beforeInstall.packageName, null);

      currentManagedPath = "/managed/2.4.5/bin/opencode";
      const afterInstall = yield* instance.snapshot.resolveMaintenance();
      assert.strictEqual(afterInstall.installPath, "/managed/2.4.5/bin/opencode");
      assert.strictEqual(afterInstall.packageName, "@opencode/cli");

      currentManagedPath = null;
      const afterRemoval = yield* instance.snapshot.resolveMaintenance();
      assert.strictEqual(afterRemoval.installPath, undefined);
      assert.strictEqual(afterRemoval.packageName, null);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "rejects sibling text generation while a shared peer authenticates and runs uninterruptible cancel teardown in fiber-then-remote order",
    () =>
      Effect.gen(function* () {
        const pollStarted = yield* Deferred.make<void>();
        const remoteCancelStarted = yield* Deferred.make<void>();
        const allowRemoteCancel = yield* Deferred.make<void>();
        const events: Array<string> = [];
        let sessionRequests = 0;

        const http = HttpClient.make((request) => {
          const path = new URL(request.url).pathname;
          const json = (body: unknown) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
          if (path === "/api/info") {
            return json(JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body));
          }
          if (path === "/api/credential") {
            return json({ data: [] });
          }
          if (path === "/api/integration") {
            return json({
              location: { directory: "/work" },
              data: [
                {
                  id: "opencode",
                  name: "OpenCode",
                  methods: [{ id: "console", type: "oauth", label: "Console" }],
                  connections: [],
                },
              ],
            });
          }
          if (path === "/api/integration/opencode/connect/oauth" && request.method === "POST") {
            return json({
              location: { directory: "/work" },
              data: {
                attemptID: "con_order",
                url: "https://opencode.ai/auth",
                instructions: "Sign in",
                mode: "auto",
                time: { created: 1, expires: Date.UTC(2030, 0, 1) },
              },
            });
          }
          if (
            path === "/api/integration/opencode/connect/oauth/con_order" &&
            request.method === "GET"
          ) {
            return Deferred.succeed(pollStarted, undefined).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  events.push("fiber-interrupted");
                }),
              ),
            );
          }
          if (
            path === "/api/integration/opencode/connect/oauth/con_order" &&
            request.method === "DELETE"
          ) {
            return Effect.sync(() => {
              events.push("remote-cancel-started");
            }).pipe(
              Effect.andThen(Deferred.succeed(remoteCancelStarted, undefined)),
              Effect.andThen(Deferred.await(allowRemoteCancel)),
              Effect.andThen(
                Effect.sync(() => {
                  events.push("remote-cancel-done");
                }),
              ),
              Effect.as(HttpClientResponse.fromWeb(request, new Response(null, { status: 204 }))),
            );
          }
          if (path.startsWith("/api/session")) {
            sessionRequests += 1;
          }
          return json({ location: { directory: "/work" }, data: [] });
        });

        const baseHost = yield* ProviderHost.ProviderHost;
        const sharedHost = { ...baseHost, awaitServerReady: Effect.never };
        const makeSibling = (id: string) =>
          OpenCodeDriver.create({
            instanceId: ProviderInstanceId.make(id),
            displayName: undefined,
            environment: [],
            enabled: true,
            config: {
              ...OpenCodeDriver.defaultConfig(),
              serverUrl: "http://127.0.0.1:4096",
              serverPassword: "secret",
            },
          }).pipe(
            Effect.provideService(ProviderHost.ProviderHost, sharedHost),
            Effect.provideService(HttpClient.HttpClient, http),
          );

        const instanceA = yield* makeSibling("opencode-sibling-a");
        const instanceB = yield* makeSibling("opencode-sibling-b");
        const started = yield* instanceA.auth!.start(
          "session-a",
          Effect.void,
          "oauth:opencode:console",
        );
        yield* Deferred.await(pollStarted);

        const denied = yield* Effect.flip(
          instanceB.textGeneration.generateThreadTitle({
            cwd: "/work",
            message: "hello",
            modelSelection: { instanceId: instanceB.instanceId, model: "opencode/big-pickle" },
          }),
        );
        assert.include(denied.detail, "sign-in is changing");
        assert.strictEqual(sessionRequests, 0);

        const cancelFiber = yield* instanceA
          .auth!.cancel("session-a", started.flowId!)
          .pipe(Effect.forkChild);
        yield* Deferred.await(remoteCancelStarted);
        assert.deepStrictEqual(events, ["fiber-interrupted", "remote-cancel-started"]);

        const interruptCancel = yield* Fiber.interrupt(cancelFiber).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
        assert.isTrue(yield* instanceA.auth!.isChangingCredentials!);

        yield* Deferred.succeed(allowRemoteCancel, undefined);
        yield* Fiber.join(interruptCancel);
        assert.deepStrictEqual(events, [
          "fiber-interrupted",
          "remote-cancel-started",
          "remote-cancel-done",
        ]);
        assert.isFalse(yield* instanceA.auth!.isChangingCredentials!);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "filters untrimmed form keys, rejects malformed auth URLs and oversized device codes, and times out hung connect RPCs",
    () =>
      Effect.gen(function* () {
        const connectKeyStarted = yield* Deferred.make<void>();
        const oversizedCode = `${"ABCD-".repeat(60)}EFGH`;
        let oauthConnectCount = 0;
        let badUrlCancelled = false;
        const http = HttpClient.make((request) => {
          const path = new URL(request.url).pathname;
          const json = (body: unknown) =>
            Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
          if (path === "/api/info") {
            return json(JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body));
          }
          if (path === "/api/credential") {
            return json({ data: [] });
          }
          if (path === "/api/integration") {
            return json({
              location: { directory: "/work" },
              data: [
                {
                  id: "opencode",
                  name: "OpenCode",
                  methods: [
                    { id: "console", type: "oauth", label: "Console" },
                    {
                      type: "key",
                      label: "Untrimmed form key",
                      form: [{ key: " region ", type: "string", title: "Region" }],
                    },
                  ],
                  connections: [],
                },
                {
                  id: "acme",
                  name: "Acme",
                  methods: [{ type: "key", label: "API key" }],
                  connections: [],
                },
              ],
            });
          }
          if (path === "/api/integration/opencode/connect/oauth" && request.method === "POST") {
            oauthConnectCount += 1;
            return json({
              location: { directory: "/work" },
              data:
                oauthConnectCount === 1
                  ? {
                      attemptID: "con_bigcode",
                      url: "https://opencode.ai/device",
                      instructions: `Enter code ${oversizedCode}`,
                      mode: "auto",
                      time: { created: 1, expires: Date.UTC(2030, 0, 1) },
                    }
                  : {
                      attemptID: "con_badurl",
                      url: "http:example.com",
                      instructions: "Sign in",
                      mode: "auto",
                      time: { created: 1, expires: Date.UTC(2030, 0, 1) },
                    },
            });
          }
          if (
            (path === "/api/integration/opencode/connect/oauth/con_bigcode" ||
              path === "/api/integration/opencode/connect/oauth/con_badurl") &&
            request.method === "GET"
          ) {
            return json({
              location: { directory: "/work" },
              data: { status: "pending", time: { created: 1, expires: Date.UTC(2030, 0, 1) } },
            });
          }
          if (
            (path === "/api/integration/opencode/connect/oauth/con_bigcode" ||
              path === "/api/integration/opencode/connect/oauth/con_badurl") &&
            request.method === "DELETE"
          ) {
            if (path.endsWith("/con_badurl")) badUrlCancelled = true;
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 204 })),
            );
          }
          if (path === "/api/integration/acme/connect/key" && request.method === "POST") {
            return Deferred.succeed(connectKeyStarted, undefined).pipe(
              Effect.andThen(Effect.never),
            );
          }
          return json({ location: { directory: "/work" }, data: [] });
        });

        const baseHost = yield* ProviderHost.ProviderHost;
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-auth-validation"),
          displayName: undefined,
          environment: [],
          enabled: true,
          config: {
            ...OpenCodeDriver.defaultConfig(),
            serverUrl: "http://127.0.0.1:4096",
            serverPassword: "secret",
          },
        }).pipe(
          Effect.provideService(ProviderHost.ProviderHost, {
            ...baseHost,
            awaitServerReady: Effect.never,
          }),
          Effect.provideService(HttpClient.HttpClient, http),
        );

        const waitingBigCodeFiber = yield* instance.auth!.subscribe("session-a").pipe(
          Stream.filter((entry) => entry.phase === "waiting"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* instance.auth!.start("session-a", Effect.void, "oauth:opencode:console");
        const [waitingBigCode] = Array.from(yield* Fiber.join(waitingBigCodeFiber));
        assert.isDefined(waitingBigCode);
        yield* decodeProviderAuthState(waitingBigCode!);
        const methodIds = (waitingBigCode!.methods ?? []).map((method) => method.id);
        assert.include(methodIds, "oauth:opencode:console");
        assert.include(methodIds, "key:acme");
        assert.notInclude(methodIds, "key:opencode");
        assert.strictEqual(waitingBigCode!.authorizationUrl, "https://opencode.ai/device");
        assert.strictEqual(waitingBigCode!.interaction?.type, "browser");
        yield* instance.auth!.cancel("session-a", waitingBigCode!.flowId!);

        const failedBadUrlFiber = yield* instance.auth!.subscribe("session-a").pipe(
          Stream.filter((entry) => entry.phase === "failed"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* instance.auth!.start("session-a", Effect.void, "oauth:opencode:console");
        const [failedBadUrl] = Array.from(yield* Fiber.join(failedBadUrlFiber));
        assert.isDefined(failedBadUrl);
        yield* decodeProviderAuthState(failedBadUrl!);
        assert.isNull(failedBadUrl!.authorizationUrl);
        assert.isNull(failedBadUrl!.interaction);
        assert.include(failedBadUrl!.message ?? "", "valid sign-in URL");
        assert.isTrue(badUrlCancelled);
        assert.isFalse(yield* instance.auth!.isChangingCredentials!);

        const waitingKeyFiber = yield* instance.auth!.subscribe("session-a").pipe(
          Stream.filter(
            (entry) => entry.phase === "waiting" && entry.interaction?.type === "credentials",
          ),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* instance.auth!.start("session-a", Effect.void, "key:acme");
        const [waitingKey] = Array.from(yield* Fiber.join(waitingKeyFiber));
        assert.isDefined(waitingKey?.interaction);

        const failedKeyFiber = yield* instance.auth!.subscribe("session-a").pipe(
          Stream.filter((entry) => entry.phase === "failed"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* instance.auth!.respond!("session-a", {
          instanceId: instance.instanceId,
          flowId: waitingKey!.flowId!,
          interactionId: waitingKey!.interaction!.id,
          response: { type: "credentials", values: { key: "sk-test" } },
        });
        yield* Deferred.await(connectKeyStarted);
        yield* TestClock.adjust("31 seconds");
        const [failedKey] = Array.from(yield* Fiber.join(failedKeyFiber));
        assert.include(failedKey?.message ?? "", "Timed out connecting to Acme");
        assert.isFalse(yield* instance.auth!.isChangingCredentials!);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );
});

// npm links into opencode-ai for 1.x and @opencode/cli for 2.x.
const npmGlobalInstall = (prefix: string, packagePath: ReadonlyArray<string>, bin: string) => {
  const target = NodePath.join(prefix, "lib", "node_modules", ...packagePath, "bin", bin);
  NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
  NodeFS.writeFileSync(target, "#!/bin/sh\n");
  NodeFS.chmodSync(target, 0o755);
  const link = NodePath.join(prefix, "bin", "opencode");
  NodeFS.mkdirSync(NodePath.dirname(link), { recursive: true });
  NodeFS.symlinkSync(target, link);
  return link;
};
const resolveUpdate = (generation: "v1" | "v2", binaryPath: string) =>
  ProviderMaintenance.resolveProviderMaintenanceCapabilitiesEffect(openCodeUpdateFor(generation), {
    binaryPath,
    env: { PATH: "" },
  }).pipe(
    Effect.provideService(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make(() => Effect.die("resolving an update must not spawn")),
    ),
    Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );

it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
  "updates npm-global OpenCode by generation and runs upgrade only for its own installer's path",
  () =>
    Effect.gen(function* () {
      const root = NodeFS.realpathSync(
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-opencode-update-")),
      );
      const v2Prefix = NodePath.join(root, "v2");
      const v1Prefix = NodePath.join(root, "v1");
      const v2 = yield* resolveUpdate(
        "v2",
        npmGlobalInstall(v2Prefix, ["@opencode", "cli"], "opencode.exe"),
      );
      assert.deepStrictEqual(v2.update?.args, [
        "install",
        "-g",
        "--prefix",
        v2Prefix,
        "--allow-scripts=@opencode/cli",
        "@opencode/cli@latest",
      ]);
      const v1 = yield* resolveUpdate(
        "v1",
        npmGlobalInstall(v1Prefix, ["opencode-ai"], "opencode"),
      );
      assert.strictEqual(v1.update?.args.at(-1), "opencode-ai@latest");
      assert.isNull(
        (yield* resolveUpdate("v2", NodePath.join(v1Prefix, "bin", "opencode"))).update,
      );
      assert.isNull(
        (yield* resolveUpdate("v1", NodePath.join(v2Prefix, "bin", "opencode"))).update,
      );
      const executable = (...segments: ReadonlyArray<string>) => {
        const path = NodePath.join(root, ...segments);
        NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
        NodeFS.writeFileSync(path, "#!/bin/sh\n");
        NodeFS.chmodSync(path, 0o755);
        return path;
      };
      const launcher = executable("launcher", "opencode");
      const native = executable(".opencode", "bin", "opencode");
      for (const generation of ["v1", "v2"] as const) {
        assert.isNull((yield* resolveUpdate(generation, launcher)).update);
        const update = (yield* resolveUpdate(generation, native)).update;
        assert.deepStrictEqual(update?.args, ["upgrade", "--method", "curl"]);
        assert.strictEqual(update?.env?.HOME, root);
      }
    }),
);

const versionOutput: { current: string | undefined } = { current: undefined };
const versionProbes: Array<string> = [];
const changingRuntime = {
  runOpenCodeCommand: ({ binaryPath }: { readonly binaryPath: string }) =>
    Effect.sync(() => versionProbes.push(binaryPath)).pipe(
      Effect.andThen(
        versionOutput.current === undefined
          ? Effect.fail(
              new OpenCodeRuntime.OpenCodeRuntimeError({
                operation: "version",
                detail: "no version",
              }),
            )
          : Effect.succeed({ stdout: versionOutput.current, stderr: "", code: 0 }),
      ),
    ),
  startOpenCodeServerProcess: () => reachedServer("start"),
  connectToOpenCodeServer: () => reachedServer("connect"),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];
const layerUpdate = Layer.mergeAll(
  IdAllocator.layer,
  McpProviderSessions.layer,
  ProviderLatestVersions.layer,
  TestProviderHost.layer(),
  Layer.succeed(
    ProviderEventLoggers.ProviderEventLoggers,
    ProviderEventLoggers.NoOpProviderEventLoggers,
  ),
  Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, changingRuntime),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const openCode1Provider = (id: string, models: ReadonlyArray<string>) => ({
  id,
  name: id,
  models: Object.fromEntries(
    models.map((model) => [model, { id: model, name: model, release_date: "2026-01-01" }]),
  ),
});
const openCode1Project = "/work/project-with-config";
const openCode1UnreadableProject = "/work/unreadable-project";
const openCode1Providers = (directory: string) => {
  const all = [
    openCode1Provider("opencode", ["big-pickle"]),
    ...(directory === openCode1Project ? [openCode1Provider("uni", ["medium-gpt"])] : []),
  ];
  return { all, connected: all.map((provider) => provider.id), default: {} };
};
const openCode1Runtime = {
  runOpenCodeCommand: () => Effect.succeed({ stdout: "1.18.18\n", stderr: "", code: 0 }),
  startOpenCodeServerProcess: () =>
    Effect.succeed({
      url: "http://127.0.0.1:4096",
      version: "1.18.18",
      isRunning: Effect.succeed(true),
      exitCode: Effect.never,
    }),
  createOpenCodeSdkClient: ({ directory }: { readonly directory: string }) => ({
    provider: {
      list: () =>
        directory === openCode1UnreadableProject
          ? Promise.reject(new Error("provider list failed"))
          : Promise.resolve({ data: openCode1Providers(directory) }),
    },
    app: { agents: () => Promise.resolve({ data: [] }) },
    command: { list: () => Promise.resolve({ data: [] }) },
  }),
  loadOpenCodeInventory: () =>
    Effect.succeed({ providerList: openCode1Providers("/machine"), agents: [], skills: [] }),
  loadOpenCodeSkills: () => Effect.succeed([]),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

it.layer(Layer.mergeAll(layer, Layer.succeed(OpenCodeRuntime.OpenCodeRuntime, openCode1Runtime)))(
  "OpenCodeDriver on OpenCode 1",
  (it) => {
    it.effect("lists a project's own opencode.jsonc models in that project's snapshot", () =>
      Effect.gen(function* () {
        const instance = yield* create({}, noHttp);
        const ready = yield* instance.snapshot.streamChanges.pipe(
          Stream.filter((snapshot) => snapshot.status === "ready"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkChild,
        );
        yield* Fiber.join(ready);
        const slugsOf = (snapshot: { readonly models: ReadonlyArray<{ readonly slug: string }> }) =>
          snapshot.models.map((model) => model.slug).toSorted();

        assert.deepStrictEqual(slugsOf(yield* instance.snapshotForCwd!(openCode1Project)), [
          "opencode/big-pickle",
          "uni/medium-gpt",
        ]);
        const otherSnapshot = yield* instance.snapshotForCwd!("/work/other-project");
        assert.deepStrictEqual(slugsOf(otherSnapshot), ["opencode/big-pickle"]);
        assert.strictEqual(otherSnapshot.workspaceModels, undefined);
        assert.strictEqual(otherSnapshot.workspaceModelsPending, undefined);
        const unreadable = yield* instance.snapshotForCwd!(openCode1UnreadableProject);
        assert.deepStrictEqual(slugsOf(unreadable), ["opencode/big-pickle"]);
        assert.strictEqual(unreadable.workspaceModels, undefined);
        assert.strictEqual(unreadable.workspaceModelsPending, true);
      }),
    );

    it.effect(
      "hides managed install and in-app auth on OpenCode 1 even without an existing database",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const dataHome = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-v1-nodb-" });
          const instance = yield* OpenCodeDriver.create({
            instanceId: ProviderInstanceId.make("opencode-v1-setup"),
            displayName: undefined,
            environment: [{ name: "XDG_DATA_HOME", value: dataHome, sensitive: false }],
            enabled: true,
            usageAccess: Effect.succeed(false),
            config: OpenCodeDriver.defaultConfig(),
          }).pipe(
            Effect.provideService(HttpClient.HttpClient, noHttp),
            Effect.provideService(OpenCodeManagedBinary, {
              canInstall: true,
              resolveBinaryPath: Effect.succeed(null),
            }),
          );
          const ready = yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.status === "ready"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          );
          const [snapshot] = Array.from(yield* Fiber.join(ready));
          assert.strictEqual(snapshot?.installed, true);
          assert.strictEqual(snapshot?.setup?.canInstall, false);
          assert.strictEqual(snapshot?.setup?.canAuthenticate, false);
        }).pipe(Effect.scoped),
    );
  },
);

it.layer(layerUpdate)("OpenCodeDriver updates", (it) => {
  it.effect(
    "opens sessions through OpenCode 2 after the binary is upgraded in place from 1.x",
    () =>
      Effect.gen(function* () {
        versionOutput.current = "1.18.18\n";
        const instance = yield* create({}, noHttp);
        // Let the startup status check claim the refresh permit, then wait behind it so it
        // cannot probe after the upgrade below.
        yield* Effect.yieldNow;
        yield* instance.snapshot.refresh;
        serverStarts.length = 0;
        const openSession = instance.orchestrationAdapter
          .openSession({
            threadId: ThreadId.make("thread-upgraded"),
            providerSessionId: ProviderSessionId.make("session-upgraded"),
            modelSelection: { instanceId: instance.instanceId, model: "opencode/big-pickle" },
            runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
          })
          .pipe(Effect.scoped, Effect.flip);

        yield* openSession;
        assert.deepStrictEqual(serverStarts, ["connect"], "1.x opens through the 1.x adapter");

        versionOutput.current = "opencode v2.2.4\n";
        serverStarts.length = 0;
        yield* openSession;
        assert.notInclude(
          serverStarts,
          "connect",
          "after upgrading to 2.x, the next session must not open through the 1.x adapter",
        );
        assert.include(serverStarts, "start", "the OpenCode 2 adapter starts its server");
      }),
  );
});
