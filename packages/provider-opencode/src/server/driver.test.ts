// oxlint-disable effecttsgo/node-builtin-import -- lays out fake opencode binaries with chmod and symlinks synchronously
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t2code/contracts/baseSchemas";
import { ProviderInstanceId } from "@t2code/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t2code/contracts/settings";
import type { OpenCodeSettings } from "../settings.ts";
import * as HostProcess from "@t2code/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Duration from "effect/Duration";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as UrlParams from "effect/http/UrlParams";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProviderLatestVersions from "@t2code/provider-core/server/ProviderLatestVersions";
import * as IdAllocator from "@t2code/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t2code/provider-core/server/McpProviderSessions";
import * as ProviderEventLoggers from "@t2code/provider-core/server/ProviderEventLoggers";
import * as ProviderMaintenance from "@t2code/provider-core/server/maintenanceResolver";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCode2Client from "./v2/OpenCode2ClientService.ts";
import { OpenCodeDriver, openCodeUpdateFor } from "./driver.ts";
import { OPENCODE_2_RESPONSES, OPENCODE_2_SKILL_EVENTS, OPENCODE_2_WORKSPACE_RESPONSES, replayOpenCodeServer } from "./probeResponses.fixture.ts";
import * as TestProviderHost from "@t2code/provider-testing/TestProviderHost";

it("only probes a locally configured OpenCode server's installed CLI", () => {
  assert.isTrue(isLocalOpenCodeServerUrl("http://127.0.0.1:35768"));
  assert.isTrue(isLocalOpenCodeServerUrl("http://127.255.255.254:4096"));
  assert.isFalse(isLocalOpenCodeServerUrl("http://127.example.com:4096"));
  assert.isFalse(isLocalOpenCodeServerUrl("http://128.0.0.1:4096"));
  assert.isTrue(isLocalOpenCodeServerUrl("http://localhost:4096"));
  assert.isTrue(isLocalOpenCodeServerUrl("http://[::1]:4096"));
  assert.isFalse(isLocalOpenCodeServerUrl("https://remote.example.com:4096"));
  assert.isFalse(isLocalOpenCodeServerUrl(""));
  assert.isFalse(isLocalOpenCodeServerUrl("file:///tmp/opencode"));
});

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

const noHttp = HttpClient.make(() => Effect.die("A local binary must not be probed over HTTP"));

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
  // Warm the lazy client module once so TestClock tests don't advance past timeouts during TS transform.
  Layer.effectDiscard(
    OpenCode2Client.makeLazy.pipe(
      Effect.flatMap((client) =>
        client.connect({ baseUrl: "http://127.0.0.1:4096", password: "" }),
      ),
      Effect.provideService(HttpClient.HttpClient, noHttp),
    ),
  ),
).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

const create = (config: Partial<OpenCodeSettings>, http: HttpClient.HttpClient, enabled = true) =>
  OpenCodeDriver.create({
    instanceId: ProviderInstanceId.make("opencode-test"),
    displayName: undefined,
    // A developer's real OpenCode credentials must not reach these stubbed servers.
    environment: [{ name: "OPENCODE_AUTH_CONTENT", value: "{}", sensitive: false }],
    enabled,
    usageAccess: Effect.succeed(true),
    config: { ...OpenCodeDriver.defaultConfig(), ...config },
  }).pipe(Effect.provideService(HttpClient.HttpClient, http));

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

// A managed OpenCode 2 whose config can change while no server runs. Each start gets its own
// port, and stopping a server ends its event streams.
const makeIdlingOpenCode2Instance = Effect.gen(function* () {
  const subscribed = yield* Deferred.make<void>();
  const catalogs = { machine: [openCode2Model("opencode", "big-pickle", "Big Pickle")] };
  const servers: Array<{
    running: boolean;
    readonly streams: Set<ReadableStreamDefaultController>;
  }> = [];
  const http = HttpClient.make((request) => {
    const url = new URL(request.url);
    const json = (body: unknown, status = 200) =>
      Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body, { status })));
    const server = servers[Number(url.port) - 4096];
    if (!server?.running) return json({ _tag: "InternalServerError", message: "stopped" }, 503);
    switch (url.pathname) {
      case "/api/info":
        return json(JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body));
      case "/api/event":
        return Deferred.succeed(subscribed, undefined).pipe(
          Effect.as(
            HttpClientResponse.fromWeb(
              request,
              new Response(new ReadableStream({ start: (stream) => server.streams.add(stream) }), {
                headers: { "content-type": "text/event-stream" },
              }),
            ),
          ),
        );
      case "/api/model":
      case "/api/provider":
        return json({
          location: { directory: "/work" },
          data: url.pathname === "/api/provider" ? [] : catalogs.machine,
        });
      default:
        return json({ _tag: "NotFoundError", message: "not found" }, 404);
    }
  });
  const runtime = {
    ...openCode2Runtime,
    startOpenCodeServerProcess: ({
      verify,
    }: Parameters<OpenCodeRuntime.OpenCodeRuntime["Service"]["startOpenCodeServerProcess"]>[0]) =>
      Effect.gen(function* () {
        const server = { running: true, streams: new Set<ReadableStreamDefaultController>() };
        const url = `http://127.0.0.1:${4096 + servers.length}`;
        servers.push(server);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            server.running = false;
            for (const stream of server.streams) {
              try {
                stream.close();
              } catch {}
            }
          }),
        );
        const version = verify ? yield* verify(url) : "2.0.18";
        return {
          url,
          version,
          isRunning: Effect.sync(() => server.running),
          exitCode: Effect.never,
        };
      }),
  };
  const instance = yield* create({}, http).pipe(
    Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
  );
  const ready = yield* instance.snapshot.streamChanges.pipe(
    Stream.filter((snapshot) => snapshot.status === "ready"),
    Stream.take(1),
    Stream.runCollect,
    Effect.forkChild,
  );
  // The catalog's settle delay starts only after its first HTTP read; the first event
  // subscription is a request that follows that read.
  yield* Deferred.await(subscribed);
  yield* TestClock.adjust("5 seconds");
  yield* Fiber.join(ready);
  return {
    instance,
    catalogs,
    servers,
    // Text generation borrows a server without reading the catalog. The fake has no session
    // API, so the generation fails once it has borrowed the server.
    borrowWithoutCatalogRead: instance.textGeneration
      .generateThreadTitle({
        cwd: "/work",
        message: "Rename the thread",
        modelSelection: { instanceId: instance.instanceId, model: "opencode/big-pickle" },
      })
      .pipe(Effect.ignore, Effect.andThen(TestClock.adjust("5 seconds"))),
    // The managed server stops 30 seconds after its last borrower.
    idleOut: TestClock.adjust("31 seconds"),
  };
});

it.live("discovers models through a home-relative OpenCode wrapper", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t2-opencode-home with spaces-" });
    const binaryPath = NodePath.join(home, "opencode");
    const scriptPath = NodePath.join(home, "opencode.cjs");
    yield* fs.writeFileString(
      scriptPath,
      `if (process.argv.includes('--version')) {
        console.log('1.18.32');
      } else {
        const server = require('node:http').createServer((req, res) => {
          const route = new URL(req.url, 'http://localhost').pathname;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify(route === '/global/health'
            ? { healthy: true, version: '1.18.32' }
            : route === '/provider'
              ? { connected: ['opencode'], default: {}, all: [{
                  id: 'opencode', name: 'OpenCode', models: {
                    'big-pickle': { id: 'big-pickle', name: 'Big Pickle' }
                  }
                }] }
              : []));
        });
        server.listen(0, '127.0.0.1', () => {
          console.log('opencode server listening on http://127.0.0.1:' + server.address().port);
        });
      }`,
    );
    const windows = (yield* HostProcess.Platform) === "win32";
    const wrapperPath = windows ? `${binaryPath}.cmd` : binaryPath;
    const node = yield* HostProcess.ExecutablePath;
    yield* fs.writeFileString(
      wrapperPath,
      windows
        ? `@echo off\r\n"${node}" "${scriptPath}" %*\r\n`
        : `#!/bin/sh\nexec "${node}" "${scriptPath}" "$@"\n`,
    );
    if (!windows) yield* fs.chmod(wrapperPath, 0o755);

    const instance = yield* OpenCodeDriver.create({
      instanceId: ProviderInstanceId.make("opencode-home"),
      displayName: undefined,
      environment: [],
      enabled: true,
      config: {
        ...OpenCodeDriver.defaultConfig(),
        binaryPath: windows ? "~/opencode.cmd" : "~/opencode",
      },
    }).pipe(Effect.provideService(HostProcess.HomeDirectory, home));
    const snapshot = yield* instance.snapshot.refresh;
    assert.strictEqual(snapshot.status, "ready");
    assert.strictEqual(snapshot.version, "1.18.32");
    assert.isTrue(snapshot.models.some((model) => model.slug === "opencode/big-pickle"));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        IdAllocator.layer,
        McpProviderSessions.layer,
        ProviderLatestVersions.layer,
        TestProviderHost.layer({ runBackgroundWork: false }),
        Layer.succeed(
          ProviderEventLoggers.ProviderEventLoggers,
          ProviderEventLoggers.NoOpProviderEventLoggers,
        ),
        OpenCodeRuntime.layer.pipe(Layer.provide(OpenCodeServerLedger.layerTest)),
      ).pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer),
        ),
      ),
    ),
  ),
);

// Under MISE_OFFLINE the shim cannot install OpenCode; a normal run installs 2.x first.
const lazyMiseShim = {
  ...openCode2Runtime,
  runOpenCodeCommand: ({ environment }: { readonly environment?: NodeJS.ProcessEnv }) =>
    environment?.MISE_OFFLINE === "1"
      ? Effect.fail(
          new OpenCodeRuntime.OpenCodeRuntimeError({
            operation: "runOpenCodeCommand",
            detail: "mise ERROR Failed to install opencode@latest",
          }),
        )
      : Effect.succeed({ stdout: "opencode v2.0.18\n", stderr: "", code: 0 }),
} as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"];

it.layer(layer)("OpenCodeDriver runtime selection", (it) => {
  it.effect("never starts a 1.x server for an OpenCode 2 instance", () =>
    Effect.gen(function* () {
      const instance = yield* create({}, noHttp);
      // Let the startup status check finish so lazy text-generation loading only records its own start.
      yield* Effect.yieldNow;
      yield* instance.snapshot.refresh;
      serverStarts.length = 0;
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

  it.effect.each([
    { version: "2.3.0", enabled: false, config: '{"compaction":{"auto":true}}' },
    { version: "2.3.1", enabled: true, config: '{"compaction":{"background":false}}' },
    { version: "2.5.1", enabled: false, config: '{"compaction":{env:CONFIG}}' },
    {
      version: "2.3.1",
      enabled: false,
      config: '{ /* local */ "compaction": {"buffer": 8000,}, "model": "opencode/big-pickle", }',
      expected: { compaction: { buffer: 8000, background: false }, model: "opencode/big-pickle" },
    },
  ])(
    "starts OpenCode $version with background compaction enabled=$enabled",
    ({ version, enabled, config, expected }) =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<string | undefined>();
        yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-compaction"),
          displayName: undefined,
          environment: [{ name: "OPENCODE_CONFIG_CONTENT", value: config, sensitive: false }],
          enabled: true,
          usageAccess: Effect.succeed(false),
          config: OpenCodeDriver.defaultConfig(),
        }).pipe(
          Effect.provide(
            TestProviderHost.layer({
              settings: { ...DEFAULT_SERVER_SETTINGS, backgroundCompactionEnabled: enabled },
            }),
          ),
          Effect.provideService(HttpClient.HttpClient, noHttp),
          Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
            ...openCode2Runtime,
            runOpenCodeCommand: () =>
              Effect.succeed({ stdout: `opencode v${version}\n`, stderr: "", code: 0 }),
            startOpenCodeServerProcess: ({ environment }) =>
              Deferred.succeed(started, environment?.OPENCODE_CONFIG_CONTENT).pipe(
                Effect.andThen(reachedServer("start")),
              ),
          }),
        );
        const content = yield* Deferred.await(started);
        if (expected) assert.deepStrictEqual(JSON.parse(content ?? "null"), expected);
        else assert.strictEqual(content, config);
      }).pipe(Effect.scoped),
  );

  it.effect.each(["1.18.32", "opencode v2.2.4", "opencode v2.2.5"])(
    "advertises native goal support only for supported OpenCode versions: %s",
    (version) =>
      Effect.gen(function* () {
        const probeOffline: Array<string | undefined> = [];
        const runtime = {
          ...openCode2Runtime,
          runOpenCodeCommand: (input) =>
            Effect.sync(() => {
              probeOffline.push(input.environment?.MISE_OFFLINE);
              return {
                stdout:
                  installedVersion === null ? "unrecognized" : `opencode v${installedVersion}\n`,
                stderr: "",
                code: 0,
              };
            }),
        } as OpenCodeRuntime.OpenCodeRuntime["Service"];
        const instance = yield* create(
          { serverUrl: "http://127.0.0.1:4096" },
          replayOpenCodeServer(OPENCODE_2_RESPONSES, ""),
        ).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));

        const snapshot = yield* instance.snapshot.refresh;
        assert.strictEqual(snapshot.version, "2.0.18");
        assert.strictEqual(snapshot.installedVersion, installedVersion ?? undefined);
        const maintenance = yield* instance.snapshot.resolveMaintenance({ fresh: true });
        assert.strictEqual(maintenance.packageName, "@opencode/cli");
        assert.isNotEmpty(probeOffline);
        assert.isTrue(probeOffline.every((offline) => offline === "1"));
      }),
  );

  it.effect("skips the installed CLI probe when a localhost provider is disabled", () =>
    Effect.gen(function* () {
      const probed: string[] = [];
      const runtime = {
        ...openCode2Runtime,
        runOpenCodeCommand: () =>
          Effect.sync(() => {
            probed.push("--version");
            return { stdout: "opencode v2.1.2\n", stderr: "", code: 0 };
          }),
      } as OpenCodeRuntime.OpenCodeRuntime["Service"];
      const instance = yield* create({ serverUrl: "http://127.0.0.1:4096" }, noHttp, false).pipe(
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
      );

      const snapshot = yield* instance.snapshot.refresh;
      assert.isFalse(snapshot.enabled);
      assert.deepStrictEqual(probed, []);
    }),
  );

  it.effect("opens a session through OpenCode 2 that a lazy mise shim installs on first use", () =>
    Effect.gen(function* () {
      serverStarts.length = 0;
      const instance = yield* create({}, noHttp).pipe(
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, lazyMiseShim),
        // The background status check probes offline, which this shim always fails.
        Effect.provide(TestProviderHost.layer({ runBackgroundWork: false })),
      );

      yield* instance.orchestrationAdapter
        .openSession({
          threadId: ThreadId.make("thread-lazy-mise"),
          providerSessionId: ProviderSessionId.make("session-lazy-mise"),
          modelSelection: { instanceId: instance.instanceId, model: "opencode/big-pickle" },
          runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
        })
        .pipe(Effect.scoped, Effect.flip);
      assert.deepStrictEqual(serverStarts, ["start"], "the OpenCode 2 adapter starts its server");
      const capabilities = yield* instance.orchestrationAdapter.getCapabilities();
      assert.isTrue(capabilities.sessions.supportsRuntimeModeSwitchInSession);
    }),
  );

  it.effect("does not scan a workspace through a 1.x server it could not probe offline", () =>
    Effect.gen(function* () {
      serverStarts.length = 0;
      const instance = yield* create({}, noHttp).pipe(
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, lazyMiseShim),
      );

      yield* Effect.flip(instance.snapshotForCwd!(process.cwd()));
      assert.deepStrictEqual(serverStarts, []);
    }),
  );

  it.effect.each([
    "1.18.32",
    "opencode v2.0.18",
    "opencode v2.2.4",
    "opencode v2.2.5",
    "opencode v2.2.6",
  ])("advertises native goal support only for supported OpenCode versions: %s", (version) =>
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

  it.effect("uses the connected OpenCode version for goal support after an upgrade", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "opencode-upgraded-goals-" });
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
      const http = HttpClient.make((request) => {
        const path = new URL(request.url).pathname;
        if (path === "/api/info")
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({
                ...JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body),
                version: "2.2.5",
              }),
            ),
          );
        if (path === "/api/model")
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ location: { directory: "/work" }, data: [] }),
            ),
          );
        if (path === "/api/event")
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(new ReadableStream(), {
                headers: { "content-type": "text/event-stream" },
              }),
            ),
          );
        return Effect.die(`Unexpected request: ${path}`);
      });
      const instance = yield* create({ binaryPath }, http).pipe(
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
          ...openCode2Runtime,
          runOpenCodeCommand: () =>
            Effect.succeed({ stdout: "opencode v2.2.4", stderr: "", code: 0 }),
          startOpenCodeServerProcess: ({ verify }) =>
            Effect.gen(function* () {
              const url = "http://127.0.0.1:4096";
              const version = verify ? yield* verify(url) : "2.2.5";
              return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
            }),
        }),
      );
      yield* instance.snapshot.resolveMaintenance({ fresh: true });
      assert.isFalse(
        (yield* instance.orchestrationAdapter.getCapabilities()).turns.supportsNativeGoals,
      );
      const session = yield* instance.orchestrationAdapter.openSession({
        threadId: ThreadId.make("upgraded-goal"),
        providerSessionId: ProviderSessionId.make("upgraded-goal"),
        modelSelection: { instanceId: instance.instanceId, model: "opencode/big-pickle" },
        runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
      });
      assert.isTrue(session.providerSession.capabilities.turns.supportsNativeGoals);
      assert.isTrue(
        (yield* instance.orchestrationAdapter.getCapabilities()).turns.supportsNativeGoals,
      );
    }),
  );

  it.effect("answers capability reads without waiting on an unreachable server", () =>
    Effect.gen(function* () {
      const hang = HttpClient.make(() => Effect.never);
      const instance = yield* create({ serverUrl: "http://127.0.0.1:9" }, hang);

      const capabilities = yield* instance.orchestrationAdapter
        .getCapabilities()
        .pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.isDefined(capabilities.pollUnsafe());
      yield* Fiber.join(capabilities);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each(["/api/debug/location", "/api/event"])(
    "lists workspace skills from an external OpenCode 2 server whose %s never answers",
    (stalled) =>
      Effect.gen(function* () {
        const answers: Record<string, string> = {
          "/api/info": OPENCODE_2_RESPONSES["/api/info"].body,
          "/api/debug/location": "[]",
          "/api/model": '{"location":{"directory":"/work"},"data":[]}',
          "/api/provider": '{"location":{"directory":"/work"},"data":[]}',
          "/api/command": OPENCODE_2_WORKSPACE_RESPONSES["/api/command"].body,
          "/api/skill": OPENCODE_2_WORKSPACE_RESPONSES["/api/skill"].body,
        };
        const http = HttpClient.make((request) => {
          const path = new URL(request.url).pathname;
          if (path === stalled) return Effect.never;
          if (path === "/api/event")
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                new Response(new ReadableStream(), {
                  headers: { "content-type": "text/event-stream" },
                }),
              ),
            );
          const body = answers[path];
          return body === undefined
            ? Effect.die(`Unexpected request: ${path}`)
            : Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(JSON.parse(body))));
        });
        const instance = yield* create({ serverUrl: "http://127.0.0.1:4096" }, http);

        const snapshot = yield* instance.snapshotForCwd!("/work").pipe(Effect.forkChild);
        yield* TestClock.adjust("30 seconds");
        const { skills } = yield* Fiber.join(snapshot);
        assert.include(
          skills.map((skill) => skill.name),
          "plum",
        );
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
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
      // A real skill file under a top-level /builtin directory keeps its path.
      const allSkills = OPENCODE_2_WORKSPACE_RESPONSES["/api/skill"].body.replace(
        "/work/.opencode/",
        "/builtin/work/.opencode/",
      );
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
          case "/api/model/default":
            return afterScan('{"location":{"directory":"/work"}}');
          case "/api/command":
            return json(OPENCODE_2_WORKSPACE_RESPONSES["/api/command"].body);
          case "/api/skill":
            return Deferred.isDone(scanEnded).pipe(
              Effect.flatMap((done) => json(done ? allSkills : builtinSkills)),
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
      assert.deepEqual(
        skills.map((skill) => skill.path),
        ["skill://opencode", "/builtin/work/.opencode/skills/plum/SKILL.md", "skill://report"],
      );
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  // OpenCode 2.4.2 announces a skill that appears after a location's scan with another
  // skill.updated: a SKILL.md written while T2 is open, or an MCP server's skills once it connects.
  const makeLateSkillServer = Effect.gen(function* () {
    let skillsRead = yield* Deferred.make<void>();
    let skillAdded = false;
    const streams = new Set<ReadableStreamDefaultController<Uint8Array>>();
    const send = (event: string, directory: string) =>
      Effect.sync(() => {
        const data = event.replace(
          '"directory":"/work"',
          `"directory":${JSON.stringify(directory)}`,
        );
        const frame = new TextEncoder().encode(`data: ${data}\n\n`);
        for (const stream of streams) {
          try {
            stream.enqueue(frame);
          } catch {
            streams.delete(stream);
          }
        }
      });
    const listed = JSON.parse(OPENCODE_2_WORKSPACE_RESPONSES["/api/skill"].body);
    const lateSkill = {
      id: "review",
      name: "review",
      description: "Review the current diff",
      path: "/work/.opencode/skills/review/SKILL.md",
      content: "Review the diff.",
    };
    const http = HttpClient.make((request) => {
      const path = new URL(request.url).pathname;
      const json = (body: unknown) =>
        Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(body)));
      switch (path) {
        case "/api/info":
          return json(JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body));
        case "/api/event":
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              new Response(new ReadableStream({ start: (stream) => streams.add(stream) }), {
                headers: { "content-type": "text/event-stream" },
              }),
            ),
          );
        case "/api/debug/location":
          return json([]);
        case "/api/provider":
        case "/api/model":
          return json({ location: { directory: "/work" }, data: [] });
        case "/api/command":
          return json(JSON.parse(OPENCODE_2_WORKSPACE_RESPONSES["/api/command"].body));
        case "/api/skill":
          return Deferred.succeed(skillsRead, undefined).pipe(
            Effect.andThen(
              json(skillAdded ? { ...listed, data: [...listed.data, lateSkill] } : listed),
            ),
          );
        default:
          return Effect.die(`Unexpected request: ${path}`);
      }
    });
    const instance = yield* create({ serverUrl: "http://127.0.0.1:4096" }, http);
    const skillNames = (cwd: string) =>
      Effect.gen(function* () {
        const read = yield* instance.snapshotForCwd!(cwd).pipe(Effect.forkChild);
        yield* TestClock.adjust("10 seconds");
        return (yield* Fiber.join(read)).skills.map((skill) => skill.name);
      });
    return {
      skillNames,
      /** Opens a project OpenCode has not loaded: T2 reads, then OpenCode ends the scan. */
      open: (cwd: string) =>
        Effect.gen(function* () {
          skillsRead = yield* Deferred.make<void>();
          const read = yield* instance.snapshotForCwd!(cwd).pipe(Effect.forkChild);
          yield* Deferred.await(skillsRead);
          yield* send(OPENCODE_2_SKILL_EVENTS.scanCommands, cwd);
          yield* send(OPENCODE_2_SKILL_EVENTS.scanSkills, cwd);
          yield* TestClock.adjust("10 seconds");
          return (yield* Fiber.join(read)).skills.map((skill) => skill.name);
        }),
      /** A skill appears in OpenCode; returns the first cwd T2 is asked to rescan, if any. */
      addSkill: (cwd: string) =>
        Effect.gen(function* () {
          const leftover = yield* instance.workspaceRescans!.pipe(
            Stream.runHead,
            Effect.timeoutOption("1 second"),
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 second");
          assert.deepStrictEqual(yield* Fiber.join(leftover), Option.none());
          const rescan = yield* instance.workspaceRescans!.pipe(
            Stream.runHead,
            Effect.timeoutOption("5 seconds"),
            Effect.forkChild,
          );
          skillAdded = true;
          yield* send(OPENCODE_2_SKILL_EVENTS.skillAdded, cwd);
          yield* TestClock.adjust("5 seconds");
          return Option.flatten(yield* Fiber.join(rescan));
        }),
      dropEvents: Effect.sync(() => {
        for (const stream of streams) stream.error(new TypeError("network connection lost"));
        streams.clear();
      }).pipe(Effect.andThen(TestClock.adjust("1 second"))),
    };
  });

  it.effect("rescans a directory when OpenCode adds a skill after its scan", () =>
    Effect.gen(function* () {
      const server = yield* makeLateSkillServer;
      assert.notInclude(yield* server.open("/work"), "review");

      assert.deepStrictEqual(yield* server.addSkill("/work"), Option.some("/work"));
      assert.include(yield* server.skillNames("/work"), "review");
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("rescans for a skill added after the server's event stream drops", () =>
    Effect.gen(function* () {
      const server = yield* makeLateSkillServer;
      yield* server.open("/work");
      yield* server.dropEvents;
      yield* server.open("/work/other");

      assert.deepStrictEqual(yield* server.addSkill("/work/other"), Option.some("/work/other"));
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

  it.effect("lists models from an external server that lacks the host's directory", () =>
    Effect.gen(function* () {
      const replay = replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret");
      const catalog = (directory: string | undefined) => ({
        location: { directory: directory ?? "/srv/remote" },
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
      });
      // Like a real remote OpenCode 2 server: a directory it does not have is a 404.
      const server = HttpClient.make((request) => {
        const url = new URL(request.url);
        if (url.pathname !== "/api/model" && url.pathname !== "/api/provider") {
          return replay.execute(request);
        }
        const directory = Option.getOrUndefined(
          UrlParams.getFirst(request.urlParams, "location[directory]"),
        );
        const known = directory === undefined || directory === "/srv/remote";
        const body = known
          ? url.pathname === "/api/model"
            ? catalog(directory)
            : {
                location: { directory: directory ?? "/srv/remote" },
                data: [
                  {
                    id: "opencode",
                    integrationID: "opencode",
                    name: "OpenCode Zen",
                    activation: "enabled",
                    package: "@opencode/ai/providers/openai-compatible",
                    settings: {},
                  },
                ],
              }
          : {
              _tag: "LocationNotFoundError",
              message: `Location not found: ${directory}`,
            };
        return Effect.succeed(
          HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify(body), {
              status: known ? 200 : 404,
              headers: { "content-type": "application/json" },
            }),
          ),
        );
      });
      const instance = yield* create(
        { serverUrl: "http://127.0.0.1:4096", serverPassword: "secret" },
        server,
      );
      const settled = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter(
          (snapshot) =>
            snapshot.installed && (snapshot.status === "ready" || snapshot.status === "error"),
        ),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* TestClock.adjust("5 seconds");
      const [snapshot] = Array.from(yield* Fiber.join(settled));
      assert.deepStrictEqual(
        { status: snapshot?.status, message: snapshot?.message },
        { status: "ready", message: "OpenCode 2.0.18 lists 1 model." },
      );
      assert.deepStrictEqual(
        snapshot?.models.map((model) => [model.slug, model.subProvider]),
        [["opencode/big-pickle", "OpenCode Zen"]],
      );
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


  it.effect("lists models added to OpenCode's config while its managed server was stopped", () =>
    Effect.gen(function* () {
      const { instance, catalogs, servers, borrowWithoutCatalogRead, idleOut } =
        yield* makeIdlingOpenCode2Instance;
      assert.deepStrictEqual(
        (yield* instance.snapshot.getSnapshot).models.map((model) => model.slug),
        ["opencode/big-pickle"],
      );

      yield* idleOut;
      assert.isFalse(servers[0]?.running);
      catalogs.machine = [...catalogs.machine, openCode2Model("uni", "medium-gpt", "Medium GPT")];
      const relisted = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter((snapshot) => snapshot.models.length > 1),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* borrowWithoutCatalogRead;
      assert.strictEqual(servers.length, 2, "the borrow starts a fresh server");

      const [snapshot] = Array.from(yield* Fiber.join(relisted));
      assert.deepStrictEqual(snapshot?.models.map((model) => model.slug).toSorted(), [
        "opencode/big-pickle",
        "uni/medium-gpt",
      ]);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each(["models-unavailable", "providers-unavailable"] as const)(
    "reports a project's catalog unknown when its read fails (%s)",
    (projectCatalog) =>
      Effect.gen(function* () {
        const snapshotFor = yield* makeOpenCode2ProjectInstance(projectCatalog);

        const projectSnapshot = yield* snapshotFor(openCode2Project);
        assert.deepStrictEqual(
          projectSnapshot.models.map((entry) => entry.slug),
          ["opencode/big-pickle"],
        );
        assert.strictEqual(projectSnapshot.workspaceModels, undefined);
        assert.strictEqual(projectSnapshot.workspaceModelsPending, true);
      }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect("does not retry a rejected server password in the background", () =>
    Effect.gen(function* () {
      const releaseResponse = yield* Deferred.make<void>();
      const requested: Array<string> = [];
      const server = replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret", requested);
      const instance = yield* create(
        { serverUrl: "http://127.0.0.1:4096", serverPassword: "wrong" },
        HttpClient.make((request) =>
          Deferred.await(releaseResponse).pipe(Effect.andThen(server.execute(request))),
        ),
      );
      // Wait for startup and its maintenance enrichment, both of which probe.
      const rejected = yield* instance.snapshot.streamChanges.pipe(
        Stream.filter(
          (snapshot) => snapshot.status === "error" && snapshot.versionAdvisory !== undefined,
        ),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(releaseResponse, undefined);
      const [snapshot] = Array.from(yield* Fiber.join(rejected));
      assert.strictEqual(snapshot?.version, null);
      assert.strictEqual(snapshot?.auth.status, "unauthenticated");
      const readsAfterRejection = requested.length;

      yield* TestClock.adjust("15 minutes");
      assert.strictEqual(requested.length, readsAfterRejection);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { status: 200, data: null, reason: "unsupported" },
    { status: 404, data: null, reason: "unsupported" },
    { status: 503, data: null, reason: "probeFailed" },
    {
      status: 200,
      data: {
        workspace: {
          id: "remote-workspace",
          name: "Remote workspace",
          usageURL: "https://opencode.ai/console/remote-workspace",
        },
        budgets: [
          {
            id: "all",
            limit: 20,
            spent: 15,
            scope: "combined",
            per: "set",
            coverage: "all",
            models: [],
            shared: true,
            resetsAt: 1793491200000,
          },
        ],
      },
      reason: undefined,
    },
  ])(
    "reads external workspace usage without local credentials, HTTP $status, $reason",
    (scenario) =>
      Effect.gen(function* () {
        const replay = replayOpenCodeServer(OPENCODE_2_RESPONSES, "secret");
        const server = HttpClient.make((request) => {
          assert.notInclude(request.url, "opencode.ai/zen");
          const path = new URL(request.url).pathname;
          if (path === "/api/experimental/usage/limits" || path === "/api/provider") {
            assert.strictEqual(request.headers.authorization, "Basic b3BlbmNvZGU6c2VjcmV0");
            if (Array.from(request.urlParams).length > 0) {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({ message: "Location not found" }, { status: 404 }),
                ),
              );
            }
            if (path === "/api/provider") {
              return Effect.succeed(
                HttpClientResponse.fromWeb(
                  request,
                  Response.json({
                    location: { directory: "/work" },
                    data: [
                      { id: "opencode", integrationID: "opencode" },
                      { id: "opencode-go", integrationID: "opencode" },
                      { id: "github-copilot", integrationID: "github-copilot" },
                    ],
                  }),
                ),
              );
            }
            return Effect.succeed(
              HttpClientResponse.fromWeb(
                request,
                Response.json(
                  {
                    location: { directory: "/work" },
                    data: scenario.data,
                  },
                  { status: scenario.status },
                ),
              ),
            );
          }
          return replay.execute(request);
        });
        const instance = yield* create(
          { serverUrl: "https://remote.example", serverPassword: "secret" },
          server,
        );
        const [snapshot] = Array.from(
          yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
            Stream.take(1),
            Stream.runCollect,
          ),
        );
        assert.strictEqual(snapshot?.usageLimits?.unavailable?.reason, scenario.reason);
        if (scenario.reason === undefined) {
          assert.strictEqual(snapshot?.usageLimits?.windows[0]?.usedPercent, 75);
          assert.strictEqual(snapshot?.usageLimits?.externalUsage?.label, "Remote workspace");
          assert.deepStrictEqual(snapshot?.usageLimits?.windows[0]?.providerIds, ["opencode"]);
        } else {
          assert.deepStrictEqual(snapshot?.usageLimits?.windows, []);
        }
      }),
  );

  it.effect.each(
    [
      { name: "recovers" },
      { name: "skips without demand", demand: false },
      { name: "respects a disabled interval", intervalOff: true },
      { name: "skips disabled instances", enabled: false },
      { name: "skips unsupported usage", unsupported: true },
    ].map((scenario) => ({
      enabled: true,
      demand: true,
      intervalOff: false,
      unsupported: false,
      ...scenario,
    })),
  )("Go usage recovery $name without restarting a ready catalog", (scenario) =>
    Effect.gen(function* () {
      const usageStarted = yield* Deferred.make<void>();
      let usageReads = 0;
      let serverStarts = 0;
      let modelReads = 0;
      const server = HttpClient.make((request) => {
        if (request.url === "https://opencode.ai/zen/go/v1/usage") {
          usageReads += 1;
          assert.strictEqual(request.headers.authorization, "Bearer test-go-key");
          if (scenario.unsupported)
            return Effect.succeed(
              HttpClientResponse.fromWeb(request, new Response(null, { status: 403 })),
            );
          if (usageReads === 1)
            return Deferred.succeed(usageStarted, undefined).pipe(Effect.andThen(Effect.never));
          const window = { percent: 10, resetsAt: "2026-11-01T00:00:00.000Z" };
          return Effect.succeed(
            HttpClientResponse.fromWeb(
              request,
              Response.json({ usage: { rolling: window, weekly: window, monthly: window } }),
            ),
          );
        }
        const path = new URL(request.url).pathname;
        if (path === "/api/experimental/usage/limits")
          return Effect.succeed(
            HttpClientResponse.fromWeb(request, new Response(null, { status: 404 })),
          );
        if (path === "/api/model") modelReads += 1;
        const body =
          path === "/api/info"
            ? JSON.parse(OPENCODE_2_RESPONSES["/api/info"].body)
            : {
                location: { directory: "/work" },
                data:
                  path === "/api/model"
                    ? [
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
                          cost: [],
                          status: "active",
                          enabled: true,
                          limit: { context: 1000000, output: 65536 },
                        },
                      ]
                    : [],
              };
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
            serverStarts += 1;
            const url = "http://127.0.0.1:4096";
            const version = verify ? yield* verify(url) : "2.0.18";
            return { url, version, isRunning: Effect.succeed(true), exitCode: Effect.never };
          }),
      };
      const instance = yield* OpenCodeDriver.create({
        instanceId: ProviderInstanceId.make("opencode-usage-recovery"),
        usageAccess: Effect.succeed(true),
        displayName: undefined,
        environment: [
          {
            name: "OPENCODE_AUTH_CONTENT",
            sensitive: true,
            value: JSON.stringify({
              "opencode-go": { type: "api", key: "test-go-key" },
            }),
          },
        ],
        enabled: scenario.enabled,
        config: OpenCodeDriver.defaultConfig(),
      }).pipe(
        Effect.provide(
          TestProviderHost.layer({
            runBackgroundWork: scenario.demand,
            settings: scenario.intervalOff
              ? {
                  ...DEFAULT_SERVER_SETTINGS,
                  backgroundActivity: {
                    ...DEFAULT_SERVER_SETTINGS.backgroundActivity,
                    profile: "custom",
                    overrides: { providerHealthRefreshInterval: Duration.zero },
                  },
                }
              : DEFAULT_SERVER_SETTINGS,
          }),
        ),
        Effect.provideService(HttpClient.HttpClient, server),
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime),
      );
      const initial = scenario.enabled
        ? yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.usageLimits !== undefined),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          )
        : undefined;
      if (scenario.enabled && !scenario.unsupported) yield* Deferred.await(usageStarted);
      yield* TestClock.adjust("5 seconds");
      const failed = initial
        ? Array.from(yield* Fiber.join(initial))[0]
        : yield* instance.snapshot.getSnapshot;
      if (scenario.enabled) {
        assert.strictEqual(failed?.status, "ready");
        assert.strictEqual(failed?.auth.status, "authenticated");
      }
      const initialReason =
        scenario.enabled && !scenario.unsupported ? "probeFailed" : "unsupported";
      assert.strictEqual(failed?.usageLimits?.unavailable?.reason, initialReason);
      const catalogReads = modelReads;
      const starts = serverStarts;

      const shouldRecover =
        scenario.enabled && scenario.demand && !scenario.intervalOff && !scenario.unsupported;
      const recovery = shouldRecover
        ? yield* instance.snapshot.streamChanges.pipe(
            Stream.filter((snapshot) => snapshot.usageLimits?.windows.length === 3),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkChild,
          )
        : undefined;
      yield* TestClock.adjust("5 minutes");
      const recovered = yield* instance.snapshot.getSnapshot;
      const expectedReads = !scenario.enabled ? 0 : shouldRecover ? 2 : 1;
      assert.strictEqual(usageReads, expectedReads);
      if (recovery) assert.deepStrictEqual(Array.from(yield* Fiber.join(recovery)), [recovered]);
      assert.strictEqual(
        recovered.usageLimits?.unavailable?.reason,
        shouldRecover ? undefined : initialReason,
      );
      assert.deepStrictEqual(
        recovered.usageLimits?.windows.map((window) => window.kind),
        shouldRecover ? ["session", "weekly", "monthly"] : [],
      );
      assert.strictEqual(modelReads, catalogReads);
      assert.strictEqual(serverStarts, starts);
      yield* TestClock.adjust("15 minutes");
      assert.strictEqual(usageReads, expectedReads);
      assert.strictEqual(modelReads, catalogReads);
      assert.strictEqual(serverStarts, starts);
    }).pipe(Effect.scoped, Effect.provide(TestClock.layer())),
  );

  it.effect.each([
    { name: "reads Go usage from a stored key", usageAccess: true },
    { name: "reads no Go key before usage access is allowed", usageAccess: false },
  ])("$name when the local server has no Console workspace", ({ usageAccess }) =>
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
        NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-opencode-update-")),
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
  createOpenCodeSdkClient: ({ directory }: { readonly directory: string }) =>
    Effect.succeed({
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
  },
);

it.layer(layerUpdate)("OpenCodeDriver updates", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "offers no package update for an unknown version and follows a changed one on a fresh read",
    () =>
      Effect.gen(function* () {
        const root = NodeFS.realpathSync(
          NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t2-opencode-driver-update-")),
        );
        const binaryPath = npmGlobalInstall(NodePath.join(root, "v1"), ["opencode-ai"], "opencode");
        const instance = yield* OpenCodeDriver.create({
          instanceId: ProviderInstanceId.make("opencode-update"),
          displayName: undefined,
          environment: [],
          enabled: true,
          config: { ...OpenCodeDriver.defaultConfig(), binaryPath },
        }).pipe(Effect.provideService(HttpClient.HttpClient, noHttp));

        versionOutput.current = undefined;
        const unknown = yield* instance.snapshot.resolveMaintenance({ fresh: true });
        assert.isNull(unknown.update);
        assert.isNull(unknown.packageName);

        versionOutput.current = "1.18.32\n";
        const v1 = yield* instance.snapshot.resolveMaintenance({ fresh: true });
        assert.strictEqual(v1.packageName, "opencode-ai");

        versionOutput.current = "opencode v2.0.18\n";
        const v2 = yield* instance.snapshot.resolveMaintenance({ fresh: true });
        assert.strictEqual(v2.packageName, "@opencode/cli");
        assert.isNull(v2.update);
      }),
  );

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
