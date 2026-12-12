// oxlint-disable effecttsgo/node-builtin-import -- a real HTTP and WebSocket server stands in for a Namespace Mac's device hub.
import * as NodeHttp from "node:http";
import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeWS from "@effect/platform-node/NodeWS";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSessionId,
  type NamespaceDeviceHostConfig,
  ThreadId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { HttpRouter, HttpServer } from "effect/http";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as DeviceHubProxy from "./DeviceHubProxy.ts";
import * as DeviceService from "./DeviceService.ts";
import * as NamespaceDeviceHost from "./NamespaceDeviceHost.ts";

const RUNNING = "6E1F3A52-0C7B-4F7E-9D1A-2B3C4D5E6F70";
const SHUT_DOWN = "0A9B8C7D-6E5F-4A3B-2C1D-0E9F8A7B6C5D";
const NEWEST_IPHONE = "F0E1D2C3-B4A5-4968-8776-655443322110";
// The port the hub listens on on the Mac; the forward reports the local one.
const REMOTE_HUB_PORT = 41_234;
const config: NamespaceDeviceHostConfig = {
  kind: "namespace",
  id: "namespace",
  label: "Namespace Macs",
};
const verifyMac = { cluster_id: "tkbgdh6fp4seo", labels: { "verify-ios": "vios-p22-driver" } };

describe("Namespace device ids and nsc output", () => {
  it("names a Mac, then each simulator on it, and nothing else", () => {
    for (const id of [
      { kind: "instance", instanceId: "tkbgdh6fp4seo" },
      { kind: "simulator", instanceId: "tkbgdh6fp4seo", udid: RUNNING },
    ] as const) {
      expect(
        NamespaceDeviceHost.parseNamespaceDeviceId(NamespaceDeviceHost.formatNamespaceDeviceId(id)),
      ).toEqual(id);
    }
    for (const other of ["eas-ios", RUNNING, "ns:", "ns:a:b:c", "simlock:ios:iPhone"]) {
      expect(NamespaceDeviceHost.parseNamespaceDeviceId(other)).toBeNull();
    }
  });

  it("selects running macOS instances by id and by label key or key=value", () => {
    const listed = [
      { ...verifyMac, shape: { os: "macos" } },
      { cluster_id: "plainmac", labels: {}, shape: { os: "macos" } },
      { cluster_id: "otherrun", labels: { "verify-ios": "other" }, shape: { os: "macos" } },
      {
        cluster_id: "linuxbox",
        labels: { "verify-ios": "vios-p22-driver" },
        shape: { os: "linux" },
      },
    ];
    const ids = (filter: Pick<NamespaceDeviceHostConfig, "instanceId" | "labelFilter">) =>
      NamespaceDeviceHost.selectNamespaceInstances(filter, listed).map(
        (instance) => instance.instanceId,
      );
    expect(NamespaceDeviceHost.selectNamespaceInstances({}, listed)).toEqual([
      { instanceId: "tkbgdh6fp4seo", name: "vios-p22-driver (tkbgdh6fp4seo)" },
      { instanceId: "plainmac", name: "plainmac" },
      { instanceId: "otherrun", name: "other (otherrun)" },
    ]);
    expect(ids({ instanceId: "plainmac" })).toEqual(["plainmac"]);
    expect(ids({ labelFilter: "verify-ios" })).toEqual(["tkbgdh6fp4seo", "otherrun"]);
    expect(ids({ labelFilter: "verify-ios=vios-p22-driver" })).toEqual(["tkbgdh6fp4seo"]);
  });

  it("reads the forward's local port and a remote command's own exit status", () => {
    expect(NamespaceDeviceHost.parseListeningPort("Listening on 127.0.0.1:40567")).toBe(40567);
    expect(NamespaceDeviceHost.parseListeningPort("Listening on 0.0.0.0:40567")).toBeNull();
    expect(
      NamespaceDeviceHost.splitNscStderr(
        "No such device\n\n========================================\nFailed: Process exited with status 3\n========================================\n",
      ),
    ).toEqual({ stderr: "No such device\n", remoteExitCode: 3 });
  });

  it("routes a simulator's stream and input to its Mac by UDID, and nothing for a Mac", () => {
    const id = `ns:tkbgdh6fp4seo:${RUNNING}`;
    expect(
      NamespaceDeviceHost.routeHubRequest(
        `/vendor/serve-sim/helper/${encodeURIComponent(id)}/stream.avcc`,
        new URLSearchParams(),
      ),
    ).toEqual({
      instanceId: "tkbgdh6fp4seo",
      pathAndQuery: `/vendor/serve-sim/helper/${RUNNING}/stream.avcc`,
    });
    expect(
      NamespaceDeviceHost.routeHubRequest(
        "/vendor/serve-sim/helper/ws",
        new URLSearchParams({ device: id, video: "0" }),
      ),
    ).toEqual({
      instanceId: "tkbgdh6fp4seo",
      pathAndQuery: `/vendor/serve-sim/helper/ws?device=${RUNNING}&video=0`,
    });
    for (const [path, search] of [
      ["/vendor/serve-sim/helper/ws", { device: "ns:tkbgdh6fp4seo" }],
      ["/vendor/serve-sim/helper/%E0%A4%A/config", {}],
      ["/api/devices", {}],
    ] as const) {
      expect(NamespaceDeviceHost.routeHubRequest(path, new URLSearchParams(search))).toBeNull();
    }
  });

  it("opens the simulator a Mac already runs, else its newest iPhone", () => {
    const device = (id: string, name: string, version: string, booted = false) => ({
      id,
      name,
      version,
      booted,
      platform: "ios" as const,
      physical: false,
    });
    const idle = [
      device("ipad", "iPad Pro", "iOS 27.2"),
      device("old", "iPhone 16", "iOS 26.5"),
      device("new", "iPhone 17 Pro", "iOS 27.2"),
    ];
    expect(NamespaceDeviceHost.pickSimulator(idle)?.id).toBe("new");
    expect(
      NamespaceDeviceHost.pickSimulator([...idle, device("verify", "iPad Air", "iOS 26.5", true)])
        ?.id,
    ).toBe("verify");
  });
});

interface HubSimulator {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly booted: boolean;
}

/** The device hub on a Mac: requires its token everywhere but /readyz, and records each call. */
const startHub = Effect.acquireRelease(
  Effect.promise(
    () =>
      new Promise<{
        readonly server: NodeHttp.Server;
        readonly sockets: NodeWS.WebSocketServer;
        readonly port: number;
        readonly calls: Array<{ readonly call: string; readonly authorization?: string }>;
        readonly state: {
          simulators: ReadonlyArray<HubSimulator>;
          onReadyz?: (() => Promise<void>) | undefined;
          onBoot?: (() => Promise<void>) | undefined;
          onShutdown?: (() => Promise<void>) | undefined;
          onDevices?:
            | (() => Promise<{
                readonly status?: number;
                readonly simulators?: ReadonlyArray<HubSimulator>;
                readonly errors?: ReadonlyArray<{ readonly message: string }>;
              } | void>)
            | undefined;
        };
      }>((resolve) => {
        const calls: Array<{ call: string; authorization?: string }> = [];
        const state: {
          simulators: ReadonlyArray<HubSimulator>;
          onReadyz?: (() => Promise<void>) | undefined;
          onBoot?: (() => Promise<void>) | undefined;
          onShutdown?: (() => Promise<void>) | undefined;
          onDevices?:
            | (() => Promise<{
                readonly status?: number;
                readonly simulators?: ReadonlyArray<HubSimulator>;
                readonly errors?: ReadonlyArray<{ readonly message: string }>;
              } | void>)
            | undefined;
        } = { simulators: [] };
        const server = NodeHttp.createServer(async (request, response) => {
          const url = new URL(request.url ?? "/", "http://hub");
          if (url.pathname === "/readyz") {
            if (state.onReadyz) await state.onReadyz();
            return response.end("ok");
          }
          let body = "";
          for await (const chunk of request) body += String(chunk);
          calls.push({
            call: `${request.method} ${url.pathname}${url.search}${body ? ` ${body}` : ""}`,
            ...(request.headers.authorization
              ? { authorization: request.headers.authorization }
              : {}),
          });
          if (request.headers.authorization !== "Bearer hub-token") {
            response.statusCode = 401;
            return response.end();
          }
          const json = (value: unknown) => {
            response.setHeader("content-type", "application/json");
            response.end(JSON.stringify(value));
          };
          if (url.pathname === "/api/devices") {
            const initialSnapshot = state.simulators;
            const override = state.onDevices ? await state.onDevices() : undefined;
            if (override?.status && override.status !== 200) {
              response.statusCode = override.status;
              return response.end("unavailable");
            }
            const snapshot = override?.simulators ?? initialSnapshot;
            return json({
              simulators: snapshot.map((simulator) => ({
                ...simulator,
                platform: "ios",
                physical: false,
              })),
              emulators: [],
              ...(override?.errors ? { errors: override.errors } : {}),
            });
          }
          if (url.pathname === "/api/devices/boot") {
            if (state.onBoot) await state.onBoot();
            const { id } = JSON.parse(body) as { id: string };
            state.simulators = state.simulators.map((simulator) =>
              simulator.id === id ? { ...simulator, booted: true } : simulator,
            );
            return json({ ok: true, id });
          }
          if (url.pathname === "/vendor/serve-sim/grid/api/shutdown") {
            const { udid } = JSON.parse(body) as { udid: string };
            state.simulators = state.simulators.map((simulator) =>
              simulator.id === udid ? { ...simulator, booted: false } : simulator,
            );
            if (state.onShutdown) await state.onShutdown();
            return json({ ok: true });
          }
          if (url.pathname.startsWith("/vendor/serve-sim/grid/api/")) return json({ ok: true });
          response.end(`hub ${url.pathname}${url.search}`);
        });
        const sockets = new NodeWS.WebSocketServer({ server });
        sockets.on("connection", (socket, request) => {
          calls.push({
            call: `WS ${request.url}`,
            ...(request.headers.authorization
              ? { authorization: request.headers.authorization }
              : {}),
          });
          socket.on("message", (data, binary) => socket.send(data, { binary }));
        });
        server.listen(0, "127.0.0.1", () => {
          const address = server.address();
          if (typeof address !== "object" || !address) throw new Error("Missing hub port");
          resolve({ server, sockets, port: address.port, calls, state });
        });
      }),
  ),
  ({ server, sockets }) =>
    Effect.promise(
      () =>
        new Promise<void>((resolve) => {
          for (const client of sockets.clients) client.terminate();
          sockets.close();
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
);

const encoder = new TextEncoder();

/**
 * `nsc` as the host drives it: `list`, `ssh` into a Mac for the bootstrap script or a command,
 * and `instance port-forward`, which here reports the local hub's port as its own.
 */
const fakeNsc = (hubPort: number) => {
  const world = {
    macs: [] as Array<{ cluster_id: string; labels?: Record<string, string>; os?: string }>,
    installed: true,
    signedIn: true,
    forwards: new Map<string, Deferred.Deferred<ChildProcessSpawner.ExitCode>>(),
    forwardArgs: [] as Array<ReadonlyArray<string>>,
    bootstraps: [] as Array<string>,
    commands: [] as Array<string>,
    runResult: { stdout: "", stderr: "", status: 0 },
    onList: undefined as (() => Effect.Effect<void>) | undefined,
    onBootstrapStart: undefined as (() => Effect.Effect<void>) | undefined,
  };
  const finished = (
    output: Deferred.Deferred<{ stdout: string; stderr: string; code: number }>,
    stdin: Sink.Sink<void, Uint8Array>,
  ) =>
    ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(123),
      stdout: Stream.fromEffect(Deferred.await(output)).pipe(
        Stream.map((result) => encoder.encode(result.stdout)),
      ),
      stderr: Stream.fromEffect(Deferred.await(output)).pipe(
        Stream.map((result) => encoder.encode(result.stderr)),
      ),
      all: Stream.empty,
      exitCode: Deferred.await(output).pipe(
        Effect.map((result) => ChildProcessSpawner.ExitCode(result.code)),
      ),
      exitStatus: Deferred.await(output).pipe(
        Effect.map((result) => ({
          _tag: "Exited" as const,
          code: ChildProcessSpawner.ExitCode(result.code),
        })),
      ),
      isRunning: Effect.succeed(false),
      kill: () => Effect.void,
      stdin,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
  const failed = (stderr: string) => ({
    stdout: "",
    stderr: `${stderr}\n\n========================================\nFailed: Process exited with status 1\n========================================\n`,
    code: 1,
  });
  const respond = (args: ReadonlyArray<string>, stdin: string) => {
    if (args[0] === "list") {
      return world.signedIn
        ? {
            stdout: JSON.stringify(
              world.macs.map(({ os = "macos", ...mac }) => ({ ...mac, shape: { os } })),
            ),
            stderr: "",
            code: 0,
          }
        : {
            stdout: "",
            stderr:
              "\n========================================\nFailed: \n  nsc.fetch-token\n      not logged in\n        please run `nsc login`\n",
            code: 1,
          };
    }
    const instanceId = args[2]!;
    if (!world.macs.some((mac) => mac.cluster_id === instanceId))
      return { stdout: "", stderr: `\nFailed: ${instanceId}: does not exist.\n`, code: 1 };
    const script = args.at(-1)!.slice(1, -1).replaceAll(`'"'"'`, "'");
    if (script.endsWith("exec node")) {
      const mode = /const mode = "([^"]+)"/.exec(stdin)?.[1];
      const hubHost = /const hubHost = "([^"]+)"/.exec(stdin)?.[1];
      world.bootstraps.push(`${instanceId} ${mode} ${hubHost}`);
      if (mode === "stop") return { stdout: "", stderr: "", code: 0 };
      return {
        stdout: `${JSON.stringify({
          nodePath: "/opt/homebrew/bin/node",
          platforms: [{ platform: "ios", available: true }],
          hubPort: REMOTE_HUB_PORT,
          hubToken: "hub-token",
          helpers: { serveSimAxSettings: "/mac/simax", serveSimCli: "/mac/serve-sim.js" },
        })}\n`,
        stderr: "",
        code: 0,
      };
    }
    world.commands.push(`${instanceId}: ${script.slice(script.indexOf("exec ") + 5)}`);
    const { stdout, stderr, status } = world.runResult;
    return status === 0 ? { stdout, stderr, code: 0 } : { ...failed(stderr), stdout };
  };
  const spawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      const spawnScope = yield* Scope.Scope;
      if (command._tag !== "StandardCommand") return yield* Effect.die("Unexpected command");
      if (!world.installed) {
        return yield* PlatformError.systemError({
          _tag: "NotFound",
          module: "ChildProcess",
          method: "spawn",
          description: `spawn ${command.command} ENOENT`,
        });
      }
      const args = command.args.map(String);
      if (args[0] === "instance" && args[1] === "port-forward") {
        const exit = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
        world.forwards.set(args[2]!, exit);
        world.forwardArgs.push(args);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            if (world.forwards.get(args[2]!) === exit) world.forwards.delete(args[2]!);
          }),
        );
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(456),
          stdout: Stream.make(encoder.encode(`Listening on 127.0.0.1:${hubPort}\n`)),
          stderr: Stream.empty,
          all: Stream.empty,
          exitCode: Deferred.await(exit),
          exitStatus: Deferred.await(exit).pipe(
            Effect.map((code) => ({ _tag: "Exited" as const, code })),
          ),
          isRunning: Deferred.isDone(exit).pipe(Effect.map((done) => !done)),
          kill: () => Deferred.succeed(exit, ChildProcessSpawner.ExitCode(143)).pipe(Effect.asVoid),
          stdin: Sink.drain,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }
      const output = yield* Deferred.make<{ stdout: string; stderr: string; code: number }>();
      // The bootstrap's mode arrives on stdin; anything else answers at once.
      if (!args.at(-1)?.endsWith("exec node'")) {
        const reply = respond(args, "");
        if (args[0] === "list" && world.onList) {
          const gate = world.onList;
          yield* gate().pipe(
            Effect.andThen(Deferred.succeed(output, reply)),
            Effect.ignore,
            Effect.forkScoped,
          );
        } else {
          yield* Deferred.succeed(output, reply);
        }
        return finished(output, Sink.drain);
      }
      let input = "";
      return finished(
        output,
        Sink.forEach((chunk: Uint8Array) =>
          Effect.sync(() => {
            input += new TextDecoder().decode(chunk);
          }),
        ).pipe(
          Sink.mapEffect(() => {
            const reply = respond(args, input);
            const mode = /const mode = "([^"]+)"/.exec(input)?.[1];
            if (mode === "start" && world.onBootstrapStart) {
              const gate = world.onBootstrapStart;
              return gate().pipe(
                Effect.andThen(Deferred.succeed(output, reply)),
                Effect.ignore,
                Effect.forkIn(spawnScope),
                Effect.asVoid,
              );
            }
            return Deferred.succeed(output, reply).pipe(Effect.asVoid);
          }),
        ),
      );
    }),
  );
  return { world, spawner };
};

/** A Namespace host on a fake nsc, its forwards reaching a real hub. */
const namespaceFixture = (hostConfig: NamespaceDeviceHostConfig = config) =>
  Effect.gen(function* () {
    const hub = yield* startHub;
    const { world, spawner } = fakeNsc(hub.port);
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    const host = yield* NamespaceDeviceHost.make(hostConfig).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(home, home),
          ProcessRunner.layer.pipe(
            Layer.provide(Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, spawner)),
          ),
          FetchHttpClient.layer,
        ),
      ),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
    );
    return { hub, world, host };
  });

const services = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);

describe("Namespace device host", () => {
  it.live(
    "lists Macs untouched, opens one on the simulator it runs, and lets go when it ends",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }, { cluster_id: "linuxbox", os: "linux" }];
        const ready = yield* host.ensureReady(() => Effect.void);
        const mac = {
          id: "ns:tkbgdh6fp4seo",
          platform: "ios",
          name: "iOS Simulator",
          version: "vios-p22-driver (tkbgdh6fp4seo)",
          booted: false,
          physical: false,
        } as const;
        expect((yield* ready.devices.list).devices).toEqual([mac]);
        expect(world.bootstraps).toEqual([]);

        hub.state.simulators = [
          { id: SHUT_DOWN, name: "iPhone 16", version: "iOS 26.5", booted: false },
          { id: RUNNING, name: "iPhone 17", version: "iOS 27.2", booted: true },
        ];
        const opened = yield* ready.devices.boot(mac);
        expect(opened).toBe(`ns:tkbgdh6fp4seo:${RUNNING}`);
        // The hub listens where the forward reaches it, on the port it reported.
        expect(world.bootstraps).toEqual(["tkbgdh6fp4seo start 0.0.0.0"]);
        expect(world.forwardArgs).toEqual([
          ["instance", "port-forward", "tkbgdh6fp4seo", "--target_port", String(REMOTE_HUB_PORT)],
        ]);
        // Attached as it runs: never booted again, so the app on it keeps running.
        expect(hub.calls.map(({ call }) => call)).toEqual([
          "GET /api/devices",
          `POST /vendor/serve-sim/grid/api/start {"udid":"${RUNNING}"}`,
        ]);
        expect(hub.calls.every((call) => call.authorization === "Bearer hub-token")).toBe(true);
        expect((yield* ready.devices.list).devices).toEqual([
          {
            id: `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
            platform: "ios",
            name: "iPhone 16",
            version: "iOS 26.5 · vios-p22-driver (tkbgdh6fp4seo)",
            booted: false,
            physical: false,
          },
          {
            id: opened,
            platform: "ios",
            name: "iPhone 17",
            version: "iOS 27.2 · vios-p22-driver (tkbgdh6fp4seo)",
            booted: true,
            physical: false,
          },
        ]);
        const helper = `/vendor/serve-sim/helper/${encodeURIComponent(opened)}/stream.avcc`;
        expect(yield* ready.upstream!(helper, new URLSearchParams())).toEqual({
          url: `http://127.0.0.1:${hub.port}/vendor/serve-sim/helper/${RUNNING}/stream.avcc`,
          headers: { authorization: "Bearer hub-token" },
          protocols: [],
        });

        // The ios-verify run ends and Namespace destroys its Mac.
        world.macs = [];
        expect((yield* ready.devices.list).devices).toEqual([]);
        expect(world.forwards.size).toBe(0);
        expect(yield* ready.upstream!(helper, new URLSearchParams())).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("boots the newest iPhone on an idle Mac and runs device commands there", () =>
    Effect.gen(function* () {
      const { hub, world, host } = yield* namespaceFixture();
      world.macs = [{ cluster_id: "plainmac" }];
      const ready = yield* host.ensureReady(() => Effect.void);
      hub.state.simulators = [
        { id: SHUT_DOWN, name: "iPad Pro", version: "iOS 27.2", booted: false },
        { id: NEWEST_IPHONE, name: "iPhone 17 Pro", version: "iOS 27.2", booted: false },
      ];
      const [mac] = (yield* ready.devices.list).devices;
      const opened = yield* ready.devices.boot(mac!);
      expect(opened).toBe(`ns:plainmac:${NEWEST_IPHONE}`);
      expect(hub.calls.map(({ call }) => call)).toContain(
        `POST /api/devices/boot {"platform":"ios","id":"${NEWEST_IPHONE}","name":"iPhone 17 Pro"}`,
      );

      // Device settings name the simulator by its id here; on its Mac, by UDID.
      const ui = yield* (yield* host.current)!.run("xcrun", ["simctl", "ui", opened, "appearance"]);
      expect(ui.code).toBe(0);
      expect(world.commands).toEqual([
        `plainmac: 'xcrun' 'simctl' 'ui' '${NEWEST_IPHONE}' 'appearance'`,
      ]);
      world.runResult = { stdout: "", stderr: "Invalid device state", status: 1 };
      expect(yield* ready.run("xcrun", ["simctl", "ui", opened, "appearance", "dark"])).toEqual({
        stdout: "",
        stderr: "Invalid device state\n",
        code: 1,
      });
      expect((yield* ready.run("xcrun", ["simctl", "list"])).code).toBe(127);

      yield* host.stop;
      expect(world.forwards.size).toBe(0);
      expect(world.bootstraps).toEqual(["plainmac start 0.0.0.0", "plainmac stop 0.0.0.0"]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("says what is wrong with nsc, and lists no Macs without failing", () =>
    Effect.gen(function* () {
      const reasonOf = (host: Effect.Success<ReturnType<typeof namespaceFixture>>["host"]) =>
        host
          .ensureReady(() => Effect.void)
          .pipe(
            Effect.flip,
            Effect.map((error) =>
              error._tag === "DeviceHostError" && NamespaceDeviceHost.isNscError(error.cause)
                ? error.cause.message
                : error.message,
            ),
          );
      const missing = yield* namespaceFixture();
      missing.world.installed = false;
      expect(yield* reasonOf(missing.host)).toBe(
        "nsc is not on the T3 server's PATH. Install the Namespace CLI there, or set its path for this host in Settings.",
      );
      expect(yield* missing.host.platformAvailability("ios")).toEqual({
        platform: "ios",
        available: false,
        reason:
          "nsc is not on the T3 server's PATH. Install the Namespace CLI there, or set its path for this host in Settings.",
      });
      const elsewhere = yield* namespaceFixture({ ...config, nscBinary: "/opt/nsc/bin/nsc" });
      elsewhere.world.installed = false;
      expect(yield* reasonOf(elsewhere.host)).toBe(
        "nsc was not found at /opt/nsc/bin/nsc. Fix its path for this host in Settings.",
      );

      const signedOut = yield* namespaceFixture();
      signedOut.world.signedIn = false;
      expect(yield* reasonOf(signedOut.host)).toBe(
        "nsc on the T3 server is not logged in. Run `nsc login` there as the user the server runs as, then retry.",
      );

      const idle = yield* namespaceFixture();
      const ready = yield* idle.host.ensureReady(() => Effect.void);
      expect(yield* ready.devices.list).toEqual({ devices: [], detail: undefined });
      expect((yield* idle.host.summary).platforms).toEqual([
        { platform: "ios", available: true },
        {
          platform: "android",
          available: false,
          reason: "Namespace Macs run iOS Simulators only.",
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("opens a Mac into the thread's session on its running simulator", () =>
    Effect.gen(function* () {
      const { hub, world, host } = yield* namespaceFixture();
      world.macs = [{ ...verifyMac }];
      hub.state.simulators = [
        { id: RUNNING, name: "iPhone 17", version: "iOS 27.2", booted: true },
      ];
      const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));
      const threadId = ThreadId.make("thread-namespace");
      const session = yield* service.open({
        threadId,
        hostId: host.id,
        deviceId: "ns:tkbgdh6fp4seo",
        platform: "ios",
      });
      expect(session).toMatchObject({
        hostId: host.id,
        deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
        openedAs: "ns:tkbgdh6fp4seo",
      });

      world.macs = [];
      const state = yield* service.list;
      expect(state.sessions).toEqual([]);
      expect(state.devices).toEqual([]);
      expect(world.forwards.size).toBe(0);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
      ),
    ),
  );

  it.live("streams a simulator's screen and input through the device hub proxy", () =>
    Effect.gen(function* () {
      const { hub, world, host } = yield* namespaceFixture();
      world.macs = [{ ...verifyMac }];
      hub.state.simulators = [
        { id: RUNNING, name: "iPhone 17", version: "iOS 27.2", booted: true },
      ];
      const ready = yield* host.ensureReady(() => Effect.void);
      const [mac] = (yield* ready.devices.list).devices;
      const deviceId = yield* ready.devices.boot(mac!);
      const proxy = yield* Layer.build(
        HttpRouter.serve(DeviceHubProxy.layer, { disableListenLog: true }).pipe(
          // Before the test server's own client, which would send upstream requests to itself.
          Layer.provide(FetchHttpClient.layer),
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(
            Layer.mock(SessionStore.SessionStore, {
              cookieName: "test",
              legacyCookieName: undefined,
              awaitInvalidation: () => Effect.never,
            }),
          ),
          Layer.provide(
            Layer.succeed(EnvironmentAuth.EnvironmentAuth, {
              authenticateWebSocketUpgrade: () =>
                Effect.succeed({
                  sessionId: AuthSessionId.make("test"),
                  subject: "test",
                  method: "bearer-access-token",
                  scopes: [AuthOrchestrationReadScope, AuthOrchestrationOperateScope],
                }),
            } as unknown as EnvironmentAuth.EnvironmentAuth["Service"]),
          ),
          Layer.provide(
            Layer.succeed(DeviceService.DeviceService, {
              currentReadiness: () =>
                host.current.pipe(
                  Effect.map((current) => current && { hostId: host.id, ...current }),
                ),
            } as DeviceService.DeviceService["Service"]),
          ),
        ),
      );
      const origin = HttpServer.formatAddress(Context.get(proxy, HttpServer.HttpServer).address);
      const base = `${origin}/api/device-hub/vendor/serve-sim/helper`;

      const config = yield* HttpClient.get(
        `${base}/${encodeURIComponent(deviceId)}/config?hostId=${host.id}`,
      ).pipe(
        Effect.flatMap((response) => response.text),
        Effect.provide(FetchHttpClient.layer),
      );
      expect(config).toBe(`hub /vendor/serve-sim/helper/${RUNNING}/config`);

      const socket = yield* Effect.acquireRelease(
        Effect.sync(
          () =>
            new WebSocket(
              `${base.replace(/^http/, "ws")}/ws?device=${encodeURIComponent(deviceId)}&hostId=${host.id}&wsTicket=test`,
            ),
        ),
        (socket) => Effect.sync(() => socket.close()),
      );
      socket.binaryType = "arraybuffer";
      const echoed = yield* Effect.promise(
        () =>
          new Promise<ReadonlyArray<number>>((resolve, reject) => {
            socket.addEventListener("open", () => socket.send(Uint8Array.of(0x03, 7)));
            socket.addEventListener("error", () => reject(new Error("Proxy failed")));
            socket.addEventListener("message", ({ data }) =>
              resolve(Array.from(new Uint8Array(data as ArrayBuffer))),
            );
          }),
      );
      expect(echoed).toEqual([0x03, 7]);
      expect(hub.calls.slice(-2)).toEqual([
        {
          call: `GET /vendor/serve-sim/helper/${RUNNING}/config`,
          authorization: "Bearer hub-token",
        },
        {
          call: `WS /vendor/serve-sim/helper/ws?device=${RUNNING}`,
          authorization: "Bearer hub-token",
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "stops the remote hub and leaks no forward when stopped during concurrent in-flight opens",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        hub.state.simulators = [
          { id: RUNNING, name: "iPhone 17", version: "iOS 27.2", booted: true },
        ];
        const ready = yield* host.ensureReady(() => Effect.void);
        const [mac] = (yield* ready.devices.list).devices;

        const readyzEntered = Promise.withResolvers<void>();
        const releaseReadyz = Promise.withResolvers<void>();
        hub.state.onReadyz = async () => {
          readyzEntered.resolve();
          await releaseReadyz.promise;
        };

        const openOne = yield* Effect.forkChild(Effect.exit(ready.devices.boot(mac!)));
        yield* Effect.promise(() => readyzEntered.promise);
        const openTwo = yield* Effect.forkChild(Effect.exit(ready.devices.boot(mac!)));
        yield* Effect.yieldNow;
        yield* host.stop;
        releaseReadyz.resolve();

        const [exitOne, exitTwo] = yield* Effect.all([Fiber.join(openOne), Fiber.join(openTwo)]);
        expect(Exit.isFailure(exitOne)).toBe(true);
        expect(Exit.isFailure(exitTwo)).toBe(true);
        expect(world.forwards.size).toBe(0);
        expect(world.bootstraps).toEqual([
          "tkbgdh6fp4seo start 0.0.0.0",
          "tkbgdh6fp4seo stop 0.0.0.0",
        ]);
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "does not publish a forward when discovery removes a Mac while an open is in flight",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        hub.state.simulators = [
          { id: RUNNING, name: "iPhone 17", version: "iOS 27.2", booted: true },
        ];
        const ready = yield* host.ensureReady(() => Effect.void);
        const [mac] = (yield* ready.devices.list).devices;

        const readyzEntered = Promise.withResolvers<void>();
        const releaseReadyz = Promise.withResolvers<void>();
        hub.state.onReadyz = async () => {
          readyzEntered.resolve();
          await releaseReadyz.promise;
        };

        const pendingOpen = yield* Effect.forkChild(Effect.exit(ready.devices.boot(mac!)));
        yield* Effect.promise(() => readyzEntered.promise);
        world.macs = [];
        expect(yield* ready.devices.list).toEqual({ devices: [], detail: undefined });
        releaseReadyz.resolve();

        const outcome = yield* Fiber.join(pendingOpen);
        expect(Exit.isFailure(outcome)).toBe(true);
        expect(world.forwards.size).toBe(0);
        expect(
          yield* ready.upstream!(
            "/vendor/serve-sim/helper/ws",
            new URLSearchParams({ device: `ns:tkbgdh6fp4seo:${RUNNING}` }),
          ),
        ).toBeNull();
      }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("serializes concurrent opens so an idle simulator receives only one boot request", () =>
    Effect.gen(function* () {
      const { hub, world, host } = yield* namespaceFixture();
      world.macs = [{ ...verifyMac }];
      hub.state.simulators = [
        { id: SHUT_DOWN, name: "iPhone 17", version: "iOS 27.2", booted: false },
      ];
      const ready = yield* host.ensureReady(() => Effect.void);
      const [mac] = (yield* ready.devices.list).devices;

      const bootEntered = Promise.withResolvers<void>();
      const releaseBoot = Promise.withResolvers<void>();
      hub.state.onBoot = async () => {
        bootEntered.resolve();
        await releaseBoot.promise;
      };

      const openOne = yield* Effect.forkChild(ready.devices.boot(mac!));
      yield* Effect.promise(() => bootEntered.promise);
      const openTwo = yield* Effect.forkChild(ready.devices.boot(mac!));
      yield* Effect.yieldNow;
      releaseBoot.resolve();

      const [idOne, idTwo] = yield* Effect.all([Fiber.join(openOne), Fiber.join(openTwo)]);
      expect(idOne).toBe(`ns:tkbgdh6fp4seo:${SHUT_DOWN}`);
      expect(idTwo).toBe(`ns:tkbgdh6fp4seo:${SHUT_DOWN}`);
      const bootPosts = hub.calls.filter((entry) =>
        entry.call.startsWith("POST /api/devices/boot"),
      );
      expect(bootPosts).toHaveLength(1);
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("keeps connected helper paths after a listing failure and retry", () =>
    Effect.gen(function* () {
      const { hub, world, host } = yield* namespaceFixture();
      world.macs = [{ ...verifyMac }];
      hub.state.simulators = [
        { id: RUNNING, name: "iPhone 17", version: "iOS 27.2", booted: true },
      ];
      const readyBefore = yield* host.ensureReady(() => Effect.void);
      const [mac] = (yield* readyBefore.devices.list).devices;
      yield* readyBefore.devices.boot(mac!);
      const hydrated = yield* host.current;
      expect(hydrated?.helpers.serveSimAxSettings).toBe("/mac/simax");

      world.signedIn = false;
      expect(Exit.isFailure(yield* Effect.exit(readyBefore.devices.list))).toBe(true);
      expect(yield* host.current).toBeNull();

      world.signedIn = true;
      const readyAfter = yield* host.ensureReady(() => Effect.void);
      expect(readyAfter.helpers).toEqual({
        serveSimAxSettings: "/mac/simax",
        serveSimCli: "/mac/serve-sim.js",
      });
      expect(readyAfter.nodePath).toBe("/opt/homebrew/bin/node");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live("reports a diagnostic when a connected Mac has no iOS Simulators", () =>
    Effect.gen(function* () {
      const { hub, world, host } = yield* namespaceFixture();
      world.macs = [{ ...verifyMac }];
      hub.state.simulators = [];
      const ready = yield* host.ensureReady(() => Effect.void);
      const [mac] = (yield* ready.devices.list).devices;
      expect(Exit.isFailure(yield* Effect.exit(ready.devices.boot(mac!)))).toBe(true);

      const refreshed = yield* ready.devices.list;
      expect(refreshed.devices).toEqual([]);
      expect(refreshed.detail).toContain("has no iOS Simulators");
    }).pipe(Effect.scoped, Effect.provide(services)),
  );

  it.live(
    "gives both threads a session when a second open refreshes mid-boot through DeviceService",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        hub.state.simulators = [
          { id: SHUT_DOWN, name: "iPhone 17", version: "iOS 27.2", booted: false },
        ];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        const bootEntered = Promise.withResolvers<void>();
        const releaseBoot = Promise.withResolvers<void>();
        hub.state.onBoot = async () => {
          bootEntered.resolve();
          await releaseBoot.promise;
        };

        const openOne = yield* Effect.forkChild(
          service.open({
            threadId: ThreadId.make("thread-one"),
            hostId: host.id,
            deviceId: "ns:tkbgdh6fp4seo",
            platform: "ios",
          }),
        );
        yield* Effect.promise(() => bootEntered.promise);

        // Second caller refreshes while the Mac is already connected (listing ns:<mac>:<udid>).
        const openTwo = yield* Effect.forkChild(
          service.open({
            threadId: ThreadId.make("thread-two"),
            hostId: host.id,
            deviceId: "ns:tkbgdh6fp4seo",
            platform: "ios",
          }),
        );
        yield* Effect.yieldNow;
        releaseBoot.resolve();

        const [sessionOne, sessionTwo] = yield* Effect.all([
          Fiber.join(openOne),
          Fiber.join(openTwo),
        ]);
        expect(sessionOne).toMatchObject({
          hostId: host.id,
          deviceId: `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
          openedAs: "ns:tkbgdh6fp4seo",
        });
        expect(sessionTwo).toMatchObject({
          hostId: host.id,
          deviceId: `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
          openedAs: "ns:tkbgdh6fp4seo",
        });
        const bootPosts = hub.calls.filter((entry) =>
          entry.call.startsWith("POST /api/devices/boot"),
        );
        expect(bootPosts).toHaveLength(1);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "stops the remote hub when support is disabled and the open is cancelled before SSH replies",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        hub.state.simulators = [
          { id: RUNNING, name: "iPhone 17", version: "iOS 27.2", booted: true },
        ];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        const startEntered = yield* Deferred.make<void>();
        const releaseStart = yield* Deferred.make<void>();
        world.onBootstrapStart = () =>
          Deferred.succeed(startEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseStart)),
          );

        const openFiber = yield* Effect.forkChild(
          Effect.exit(
            service.open({
              threadId: ThreadId.make("thread-cancel"),
              hostId: host.id,
              deviceId: "ns:tkbgdh6fp4seo",
              platform: "ios",
            }),
          ),
        );
        yield* Deferred.await(startEntered);
        world.onBootstrapStart = undefined;

        yield* service.configure({ enabled: false });
        yield* Fiber.interrupt(openFiber);
        yield* Deferred.succeed(releaseStart, undefined);

        expect(world.forwards.size).toBe(0);
        expect(world.bootstraps).toEqual([
          "tkbgdh6fp4seo start 0.0.0.0",
          "tkbgdh6fp4seo stop 0.0.0.0",
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "does not let an older listing overwrite a newer exclusion and boot an excluded Mac",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture({
          ...config,
          labelFilter: "verify-ios=vios-p22-driver",
        });
        world.macs = [{ ...verifyMac }];
        hub.state.simulators = [
          { id: SHUT_DOWN, name: "iPhone 17", version: "iOS 27.2", booted: false },
        ];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        const readyzEntered = Promise.withResolvers<void>();
        const releaseReadyz = Promise.withResolvers<void>();
        hub.state.onReadyz = async () => {
          readyzEntered.resolve();
          await releaseReadyz.promise;
        };

        const openFiber = yield* Effect.forkChild(
          Effect.exit(
            service.open({
              threadId: ThreadId.make("thread-stale-list"),
              hostId: host.id,
              deviceId: "ns:tkbgdh6fp4seo",
              platform: "ios",
            }),
          ),
        );
        yield* Effect.promise(() => readyzEntered.promise);

        // Hold an older listing that still matches the Mac, remove its label, then run a newer listing.
        const staleListEntered = yield* Deferred.make<void>();
        const releaseStaleList = yield* Deferred.make<void>();
        let holdNextList = true;
        world.onList = () => {
          if (!holdNextList) return Effect.void;
          holdNextList = false;
          return Deferred.succeed(staleListEntered, undefined).pipe(
            Effect.andThen(Deferred.await(releaseStaleList)),
          );
        };

        const staleListFiber = yield* Effect.forkChild(service.list);
        yield* Deferred.await(staleListEntered);

        world.macs = [{ cluster_id: "tkbgdh6fp4seo", labels: {} }];
        const freshState = yield* service.list;
        expect(freshState.devices).toEqual([]);

        yield* Deferred.succeed(releaseStaleList, undefined);
        yield* Fiber.join(staleListFiber);
        releaseReadyz.resolve();

        const openOutcome = yield* Fiber.join(openFiber);
        expect(Exit.isFailure(openOutcome)).toBe(true);
        expect(world.forwards.size).toBe(0);
        const bootPosts = hub.calls.filter((entry) =>
          entry.call.startsWith("POST /api/devices/boot"),
        );
        expect(bootPosts).toHaveLength(0);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "preserves active sessions when a stale simulator listing arrives before a transient HTTP 503",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        const simA: HubSimulator = {
          id: RUNNING,
          name: "iPhone 17",
          version: "iOS 27.2",
          booted: true,
        };
        const simB: HubSimulator = {
          id: NEWEST_IPHONE,
          name: "iPhone 17 Pro",
          version: "iOS 27.2",
          booted: true,
        };
        hub.state.simulators = [simA];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        // Open simulator A first so the Mac is connected.
        const sessionA = yield* service.open({
          threadId: ThreadId.make("thread-a"),
          hostId: host.id,
          deviceId: "ns:tkbgdh6fp4seo",
          platform: "ios",
        });
        expect(sessionA.deviceId).toBe(`ns:tkbgdh6fp4seo:${RUNNING}`);

        // Hold an older GET /api/devices response that only captured [simA].
        const staleDevicesEntered = Promise.withResolvers<void>();
        const releaseStaleDevices = Promise.withResolvers<void>();
        let holdOnce = true;
        hub.state.onDevices = async () => {
          if (!holdOnce) return undefined;
          holdOnce = false;
          staleDevicesEntered.resolve();
          await releaseStaleDevices.promise;
          return undefined;
        };

        const staleListFiber = yield* Effect.forkChild(service.list);
        yield* Effect.promise(() => staleDevicesEntered.promise);

        // Newer refresh sees [simA, simB], and a second thread opens simB.
        hub.state.simulators = [simA, simB];
        const sessionB = yield* service.open({
          threadId: ThreadId.make("thread-b"),
          hostId: host.id,
          deviceId: `ns:tkbgdh6fp4seo:${NEWEST_IPHONE}`,
          platform: "ios",
        });
        expect(sessionB.deviceId).toBe(`ns:tkbgdh6fp4seo:${NEWEST_IPHONE}`);

        // Release the stale [simA]-only response, then fail the next simulator listing with 503.
        releaseStaleDevices.resolve();
        yield* Fiber.join(staleListFiber);

        hub.state.onDevices = async () => ({ status: 503 });
        const after503 = yield* service.list;
        expect(after503.sessions.map((session) => session.deviceId).sort()).toEqual(
          [`ns:tkbgdh6fp4seo:${NEWEST_IPHONE}`, `ns:tkbgdh6fp4seo:${RUNNING}`].sort(),
        );
        expect(after503.devices.map((device) => device.id).sort()).toEqual(
          [`ns:tkbgdh6fp4seo:${NEWEST_IPHONE}`, `ns:tkbgdh6fp4seo:${RUNNING}`].sort(),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "retires an ended Mac (opened or unopened) even when another running Mac returns HTTP 503",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        const macTwo = { cluster_id: "secondmac99", labels: { "verify-ios": "other-run" } };
        world.macs = [{ ...verifyMac }, macTwo];
        hub.state.simulators = [
          { id: RUNNING, name: "iPhone 17", version: "iOS 27.2", booted: true },
        ];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        // Case 1: Mac 1 opened, Mac 2 never opened. Remove Mac 2 while Mac 1 returns 503.
        const initial = yield* service.list;
        expect(initial.devices.map((device) => device.id).sort()).toEqual([
          "ns:secondmac99",
          "ns:tkbgdh6fp4seo",
        ]);
        yield* service.open({
          threadId: ThreadId.make("thread-mac1"),
          hostId: host.id,
          deviceId: "ns:tkbgdh6fp4seo",
          platform: "ios",
        });

        world.macs = [{ ...verifyMac }];
        hub.state.onDevices = async () => ({ status: 503 });
        const afterUnopenedEnded = yield* service.list;
        expect(afterUnopenedEnded.devices.map((device) => device.id)).toEqual([
          `ns:tkbgdh6fp4seo:${RUNNING}`,
        ]);
        expect(afterUnopenedEnded.sessions.map((session) => session.deviceId)).toEqual([
          `ns:tkbgdh6fp4seo:${RUNNING}`,
        ]);

        // Case 2: Both Macs opened, remove Mac 2, overlap two refreshes while Mac 1 returns 503.
        hub.state.onDevices = undefined;
        world.macs = [{ ...verifyMac }, macTwo];
        yield* service.open({
          threadId: ThreadId.make("thread-mac2"),
          hostId: host.id,
          deviceId: "ns:secondmac99",
          platform: "ios",
        });

        world.macs = [{ ...verifyMac }];
        const firstEntered = Promise.withResolvers<void>();
        const releaseFirst = Promise.withResolvers<void>();
        let holdFirst = true;
        hub.state.onDevices = async () => {
          if (holdFirst) {
            holdFirst = false;
            firstEntered.resolve();
            await releaseFirst.promise;
          }
          return { status: 503 };
        };

        const overlapOne = yield* Effect.forkChild(service.list);
        yield* Effect.promise(() => firstEntered.promise);
        const overlapTwo = yield* service.list;
        releaseFirst.resolve();
        yield* Fiber.join(overlapOne);

        expect(overlapTwo.devices.map((device) => device.id)).toEqual([
          `ns:tkbgdh6fp4seo:${RUNNING}`,
        ]);
        expect(overlapTwo.sessions.map((session) => session.deviceId)).toEqual([
          `ns:tkbgdh6fp4seo:${RUNNING}`,
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "preserves an active sibling session when a delayed boot completes right before HTTP 503",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        const simX: HubSimulator = {
          id: SHUT_DOWN,
          name: "iPhone 17",
          version: "iOS 27.2",
          booted: false,
        };
        const simY: HubSimulator = {
          id: NEWEST_IPHONE,
          name: "iPhone 17 Pro",
          version: "iOS 27.2",
          booted: true,
        };
        hub.state.simulators = [simX];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        for (const [label, targetId] of [
          ["placeholder", "ns:tkbgdh6fp4seo"],
          ["simulator", `ns:tkbgdh6fp4seo:${SHUT_DOWN}`],
        ] as const) {
          hub.state.onDevices = undefined;
          hub.state.simulators = [simX];
          if (label === "simulator") {
            yield* service.list;
          }

          const bootEntered = Promise.withResolvers<void>();
          const releaseBoot = Promise.withResolvers<void>();
          hub.state.onBoot = async () => {
            bootEntered.resolve();
            await releaseBoot.promise;
          };

          const openX = yield* Effect.forkChild(
            service.open({
              threadId: ThreadId.make(`thread-x-${label}`),
              hostId: host.id,
              deviceId: targetId,
              platform: "ios",
            }),
          );
          yield* Effect.promise(() => bootEntered.promise);

          // While X is booting, a newer listing observes [X, Y] and another thread opens Y.
          hub.state.simulators = [simX, simY];
          const sessionY = yield* service.open({
            threadId: ThreadId.make(`thread-y-${label}`),
            hostId: host.id,
            deviceId: `ns:tkbgdh6fp4seo:${NEWEST_IPHONE}`,
            platform: "ios",
          });
          expect(sessionY.deviceId).toBe(`ns:tkbgdh6fp4seo:${NEWEST_IPHONE}`);

          // Fail all subsequent GET /api/devices with HTTP 503, then finish X's boot.
          hub.state.onDevices = async () => ({ status: 503 });
          hub.state.onBoot = undefined;
          releaseBoot.resolve();

          const sessionX = yield* Fiber.join(openX);
          expect(sessionX.deviceId).toBe(`ns:tkbgdh6fp4seo:${SHUT_DOWN}`);

          const after503 = yield* service.list;
          expect(after503.devices.map((device) => device.id).sort()).toEqual(
            [`ns:tkbgdh6fp4seo:${NEWEST_IPHONE}`, `ns:tkbgdh6fp4seo:${SHUT_DOWN}`].sort(),
          );
          expect(
            after503.sessions
              .filter(
                (session) =>
                  session.threadId === ThreadId.make(`thread-x-${label}`) ||
                  session.threadId === ThreadId.make(`thread-y-${label}`),
              )
              .map((session) => session.deviceId)
              .sort(),
          ).toEqual([`ns:tkbgdh6fp4seo:${NEWEST_IPHONE}`, `ns:tkbgdh6fp4seo:${SHUT_DOWN}`].sort());
        }
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "does not clear cached simulators when boot-time GET reports incomplete iOS discovery",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        const simA: HubSimulator = {
          id: RUNNING,
          name: "iPhone 17",
          version: "iOS 27.2",
          booted: true,
        };
        const simB: HubSimulator = {
          id: SHUT_DOWN,
          name: "iPhone 17 Pro",
          version: "iOS 27.2",
          booted: false,
        };
        hub.state.simulators = [simA, simB];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        const sessionA = yield* service.open({
          threadId: ThreadId.make("thread-a-incomplete"),
          hostId: host.id,
          deviceId: "ns:tkbgdh6fp4seo",
          platform: "ios",
        });
        expect(sessionA.deviceId).toBe(`ns:tkbgdh6fp4seo:${RUNNING}`);

        // Preliminary open refresh succeeds; boot-time GET returns incomplete iOS discovery;
        // every subsequent GET fails with HTTP 503.
        let calls = 0;
        hub.state.onDevices = async () => {
          calls += 1;
          if (calls === 1) return undefined;
          if (calls === 2) {
            return {
              simulators: [],
              errors: [
                { message: "[apple-utils] Failed to run `xcrun simctl list devices --json`" },
              ],
            };
          }
          return { status: 503 };
        };

        const sessionB = yield* service.open({
          threadId: ThreadId.make("thread-b-incomplete"),
          hostId: host.id,
          deviceId: `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
          platform: "ios",
        });
        expect(sessionB.deviceId).toBe(`ns:tkbgdh6fp4seo:${SHUT_DOWN}`);

        const after503 = yield* service.list;
        expect(after503.devices.map((device) => device.id).sort()).toEqual(
          [`ns:tkbgdh6fp4seo:${RUNNING}`, `ns:tkbgdh6fp4seo:${SHUT_DOWN}`].sort(),
        );
        expect(after503.sessions.map((session) => session.deviceId).sort()).toEqual(
          [`ns:tkbgdh6fp4seo:${RUNNING}`, `ns:tkbgdh6fp4seo:${SHUT_DOWN}`].sort(),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "accepts a complete GET arriving just after boot so sibling sessions survive a subsequent 503",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        const simX: HubSimulator = {
          id: SHUT_DOWN,
          name: "iPhone 17",
          version: "iOS 27.2",
          booted: false,
        };
        const simY: HubSimulator = {
          id: RUNNING,
          name: "iPhone 17 Pro",
          version: "iOS 27.2",
          booted: true,
        };
        hub.state.simulators = [simX, simY];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        // Open Y first so it has an active session.
        const sessionY = yield* service.open({
          threadId: ThreadId.make("thread-y-post-boot-get"),
          hostId: host.id,
          deviceId: "ns:tkbgdh6fp4seo",
          platform: "ios",
        });
        expect(sessionY.deviceId).toBe(`ns:tkbgdh6fp4seo:${RUNNING}`);

        // Hold X's boot, serve [X] on X's boot-time GET, then hold a newer complete GET [X, Y]
        // until after X's boot finishes, and fail all subsequent GETs with HTTP 503.
        const bootEntered = Promise.withResolvers<void>();
        const releaseBoot = Promise.withResolvers<void>();
        hub.state.onBoot = async () => {
          bootEntered.resolve();
          await releaseBoot.promise;
        };

        const newerGetEntered = Promise.withResolvers<void>();
        const releaseNewerGet = Promise.withResolvers<void>();
        const postBootGetEntered = Promise.withResolvers<void>();
        const releasePostBootGet = Promise.withResolvers<void>();
        let getCalls = 0;
        hub.state.onDevices = async () => {
          getCalls += 1;
          if (getCalls === 1) return { simulators: [simX, simY] }; // preliminary open(X) refresh
          if (getCalls === 2) return { simulators: [simX] }; // X's boot-time GET misses Y
          if (getCalls === 3) {
            newerGetEntered.resolve();
            await releaseNewerGet.promise;
            return { simulators: [simX, simY] };
          }
          if (getCalls === 4) {
            postBootGetEntered.resolve();
            await releasePostBootGet.promise;
          }
          return { status: 503 };
        };

        const openX = yield* Effect.forkChild(
          service.open({
            threadId: ThreadId.make("thread-x-post-boot-get"),
            hostId: host.id,
            deviceId: `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
            platform: "ios",
          }),
        );
        yield* Effect.promise(() => bootEntered.promise);

        const newerRefresh = yield* Effect.forkChild(service.list);
        yield* Effect.promise(() => newerGetEntered.promise);

        // Finish X's boot first; once the post-boot refresh starts, recordPowerState has already
        // run, so delivering the held [X, Y] GET now tests the exact post-boot race before 503.
        hub.state.onBoot = undefined;
        releaseBoot.resolve();
        yield* Effect.promise(() => postBootGetEntered.promise);

        releaseNewerGet.resolve();
        const newerState = yield* Fiber.join(newerRefresh);
        releasePostBootGet.resolve();
        const sessionX = yield* Fiber.join(openX);
        expect(sessionX.deviceId).toBe(`ns:tkbgdh6fp4seo:${SHUT_DOWN}`);
        expect(newerState.devices.map((device) => device.id).sort()).toEqual(
          [`ns:tkbgdh6fp4seo:${RUNNING}`, `ns:tkbgdh6fp4seo:${SHUT_DOWN}`].sort(),
        );

        const after503 = yield* service.list;
        expect(after503.devices.map((device) => device.id).sort()).toEqual(
          [`ns:tkbgdh6fp4seo:${RUNNING}`, `ns:tkbgdh6fp4seo:${SHUT_DOWN}`].sort(),
        );
        expect(
          after503.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${SHUT_DOWN}`)?.booted,
        ).toBe(true);
        expect(after503.sessions.map((session) => session.deviceId).sort()).toEqual(
          [`ns:tkbgdh6fp4seo:${RUNNING}`, `ns:tkbgdh6fp4seo:${SHUT_DOWN}`].sort(),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live("reflects a confirmed shutdown as stopped during subsequent HTTP 503 outages", () =>
    Effect.gen(function* () {
      const { hub, world, host } = yield* namespaceFixture();
      world.macs = [{ ...verifyMac }];
      const simX: HubSimulator = {
        id: RUNNING,
        name: "iPhone 17",
        version: "iOS 27.2",
        booted: true,
      };
      const simY: HubSimulator = {
        id: NEWEST_IPHONE,
        name: "iPhone 17 Pro",
        version: "iOS 27.2",
        booted: true,
      };
      hub.state.simulators = [simX];
      const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

      const sessionX = yield* service.open({
        threadId: ThreadId.make("thread-x-shutdown"),
        hostId: host.id,
        deviceId: "ns:tkbgdh6fp4seo",
        platform: "ios",
      });
      expect(sessionX.deviceId).toBe(`ns:tkbgdh6fp4seo:${RUNNING}`);

      // Hold a pre-shutdown GET [X(booted:true), Y(booted:true)], shut down X, then release the GET
      // and return HTTP 503 on all later GETs.
      const preShutdownGetEntered = Promise.withResolvers<void>();
      const releasePreShutdownGet = Promise.withResolvers<void>();
      let heldOnce = false;
      hub.state.onDevices = async () => {
        if (!heldOnce) {
          heldOnce = true;
          preShutdownGetEntered.resolve();
          await releasePreShutdownGet.promise;
          return { simulators: [simX, simY] };
        }
        return { status: 503 };
      };

      const preShutdownList = yield* Effect.forkChild(service.list);
      yield* Effect.promise(() => preShutdownGetEntered.promise);

      yield* service.shutdown({
        hostId: host.id,
        deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
        platform: "ios",
      });

      releasePreShutdownGet.resolve();
      yield* Fiber.join(preShutdownList);

      const during503 = yield* service.list;
      expect(
        during503.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`)?.booted,
      ).toBe(false);
      expect(
        during503.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${NEWEST_IPHONE}`)
          ?.booted,
      ).toBe(true);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
      ),
    ),
  );

  it.live(
    "ignores a late shutdown response after the simulator was reopened and confirmed running",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        hub.state.simulators = [
          { id: RUNNING, name: "iPhone 17", version: "iOS 27.2", booted: true },
        ];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        yield* service.open({
          threadId: ThreadId.make("thread-x-initial"),
          hostId: host.id,
          deviceId: "ns:tkbgdh6fp4seo",
          platform: "ios",
        });

        const shutdownApplied = Promise.withResolvers<void>();
        const releaseShutdown = Promise.withResolvers<void>();
        hub.state.onShutdown = async () => {
          shutdownApplied.resolve();
          await releaseShutdown.promise;
        };

        const shutdownFiber = yield* Effect.forkChild(
          service.shutdown({
            hostId: host.id,
            deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
            platform: "ios",
          }),
        );
        yield* Effect.promise(() => shutdownApplied.promise);
        hub.state.onShutdown = undefined;

        // Healthy GET observes X stopped; second thread reopens X; healthy GET confirms X running.
        const stoppedState = yield* service.list;
        expect(
          stoppedState.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`)
            ?.booted,
        ).toBe(false);

        const reopened = yield* service.open({
          threadId: ThreadId.make("thread-x-reopened"),
          hostId: host.id,
          deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
          platform: "ios",
        });
        expect(reopened.deviceId).toBe(`ns:tkbgdh6fp4seo:${RUNNING}`);

        const runningState = yield* service.list;
        expect(
          runningState.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`)
            ?.booted,
        ).toBe(true);

        // Switch hub listings to HTTP 503 and release the stale shutdown response.
        hub.state.onDevices = async () => ({ status: 503 });
        releaseShutdown.resolve();
        yield* Fiber.join(shutdownFiber);

        const during503 = yield* service.list;
        expect(
          during503.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`)?.booted,
        ).toBe(true);
        expect(during503.sessions.map((session) => session.threadId)).toContain(
          ThreadId.make("thread-x-reopened"),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "keeps a confirmed shutdown acknowledgement even if nsc list transiently fails mid-shutdown",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        hub.state.simulators = [
          { id: RUNNING, name: "iPhone 17", version: "iOS 27.2", booted: true },
        ];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        yield* service.open({
          threadId: ThreadId.make("thread-x-nsc-fail"),
          hostId: host.id,
          deviceId: "ns:tkbgdh6fp4seo",
          platform: "ios",
        });

        const shutdownApplied = Promise.withResolvers<void>();
        const releaseShutdown = Promise.withResolvers<void>();
        hub.state.onShutdown = async () => {
          shutdownApplied.resolve();
          await releaseShutdown.promise;
        };

        const shutdownFiber = yield* Effect.forkChild(
          service.shutdown({
            hostId: host.id,
            deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
            platform: "ios",
          }),
        );
        yield* Effect.promise(() => shutdownApplied.promise);
        hub.state.onShutdown = undefined;

        // Fail one `nsc list` (clears `ready`), restore discovery, switch hub GETs to 503,
        // and release the successful shutdown response.
        world.signedIn = false;
        yield* service.list;
        world.signedIn = true;
        hub.state.onDevices = async () => ({ status: 503 });

        releaseShutdown.resolve();
        yield* Fiber.join(shutdownFiber);

        const during503 = yield* service.list;
        expect(
          during503.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`)?.booted,
        ).toBe(false);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "ignores a late shutdown after external reopen even if a delayed pre-boot GET arrived earlier",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        const simX: HubSimulator = {
          id: SHUT_DOWN,
          name: "iPhone 17",
          version: "iOS 27.2",
          booted: false,
        };
        hub.state.simulators = [simX];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        // Hold X's boot and a pre-boot stopped GET; deliver that stopped GET right after boot
        // finishes while the post-boot refresh returns 503.
        const bootEntered = Promise.withResolvers<void>();
        const releaseBoot = Promise.withResolvers<void>();
        hub.state.onBoot = async () => {
          bootEntered.resolve();
          await releaseBoot.promise;
        };

        const preBootGetEntered = Promise.withResolvers<void>();
        const releasePreBootGet = Promise.withResolvers<void>();
        const postBootGetEntered = Promise.withResolvers<void>();
        const releasePostBootGet = Promise.withResolvers<void>();
        let bootPhaseGets = 0;
        hub.state.onDevices = async () => {
          bootPhaseGets += 1;
          if (bootPhaseGets === 1) return { simulators: [simX] }; // boot() initial GET
          if (bootPhaseGets === 2) {
            preBootGetEntered.resolve();
            await releasePreBootGet.promise;
            return { simulators: [simX] };
          }
          if (bootPhaseGets === 3) {
            postBootGetEntered.resolve();
            await releasePostBootGet.promise;
          }
          return { status: 503 };
        };

        const openX = yield* Effect.forkChild(
          service.open({
            threadId: ThreadId.make("thread-x-boot"),
            hostId: host.id,
            deviceId: "ns:tkbgdh6fp4seo",
            platform: "ios",
          }),
        );
        yield* Effect.promise(() => bootEntered.promise);

        const preBootList = yield* Effect.forkChild(service.list);
        yield* Effect.promise(() => preBootGetEntered.promise);

        hub.state.onBoot = undefined;
        releaseBoot.resolve();
        yield* Effect.promise(() => postBootGetEntered.promise);

        releasePreBootGet.resolve();
        yield* Fiber.join(preBootList);
        releasePostBootGet.resolve();
        yield* Fiber.join(openX);

        // Now shut down X (holding its response), observe stopped, reopen externally, attach,
        // observe running, then return 503 and release the stale shutdown response.
        hub.state.onDevices = undefined;
        const shutdownApplied = Promise.withResolvers<void>();
        const releaseShutdown = Promise.withResolvers<void>();
        hub.state.onShutdown = async () => {
          shutdownApplied.resolve();
          await releaseShutdown.promise;
        };

        const shutdownFiber = yield* Effect.forkChild(
          service.shutdown({
            hostId: host.id,
            deviceId: `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
            platform: "ios",
          }),
        );
        yield* Effect.promise(() => shutdownApplied.promise);
        hub.state.onShutdown = undefined;

        expect(
          (yield* service.list).devices.find(
            (device) => device.id === `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
          )?.booted,
        ).toBe(false);

        // External client boots X; second T3 thread attaches and healthy GET confirms running.
        hub.state.simulators = [{ ...simX, booted: true }];
        const attached = yield* service.open({
          threadId: ThreadId.make("thread-x-ext-attach"),
          hostId: host.id,
          deviceId: `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
          platform: "ios",
        });
        expect(attached.deviceId).toBe(`ns:tkbgdh6fp4seo:${SHUT_DOWN}`);
        expect(
          (yield* service.list).devices.find(
            (device) => device.id === `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
          )?.booted,
        ).toBe(true);

        hub.state.onDevices = async () => ({ status: 503 });
        releaseShutdown.resolve();
        yield* Fiber.join(shutdownFiber);

        const during503 = yield* service.list;
        expect(
          during503.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${SHUT_DOWN}`)?.booted,
        ).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "ignores a late shutdown after external reopen when an earlier GET also sampled X stopped",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        const simX: HubSimulator = {
          id: RUNNING,
          name: "iPhone 17",
          version: "iOS 27.2",
          booted: true,
        };
        hub.state.simulators = [simX];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        yield* service.open({
          threadId: ThreadId.make("thread-x-two-gets"),
          hostId: host.id,
          deviceId: "ns:tkbgdh6fp4seo",
          platform: "ios",
        });

        // Start GET #1 before shutdown; hold it until after hub stops X so it samples stopped.
        const earlyGetEntered = Promise.withResolvers<void>();
        const releaseEarlyGet = Promise.withResolvers<void>();
        let heldEarly = false;
        hub.state.onDevices = async () => {
          if (!heldEarly) {
            heldEarly = true;
            earlyGetEntered.resolve();
            await releaseEarlyGet.promise;
            return { simulators: hub.state.simulators };
          }
          return undefined;
        };

        const earlyList = yield* Effect.forkChild(service.list);
        yield* Effect.promise(() => earlyGetEntered.promise);

        const shutdownApplied = Promise.withResolvers<void>();
        const releaseShutdown = Promise.withResolvers<void>();
        hub.state.onShutdown = async () => {
          shutdownApplied.resolve();
          await releaseShutdown.promise;
        };

        const shutdownFiber = yield* Effect.forkChild(
          service.shutdown({
            hostId: host.id,
            deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
            platform: "ios",
          }),
        );
        yield* Effect.promise(() => shutdownApplied.promise);
        hub.state.onShutdown = undefined;

        // Release early GET #1 (observes stopped), then run GET #2 (also observes stopped).
        releaseEarlyGet.resolve();
        yield* Fiber.join(earlyList);
        expect(
          (yield* service.list).devices.find(
            (device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`,
          )?.booted,
        ).toBe(false);

        // External client boots X; second thread attaches and healthy GET confirms running.
        hub.state.simulators = [{ ...simX, booted: true }];
        yield* service.open({
          threadId: ThreadId.make("thread-x-two-gets-attach"),
          hostId: host.id,
          deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
          platform: "ios",
        });
        expect(
          (yield* service.list).devices.find(
            (device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`,
          )?.booted,
        ).toBe(true);

        hub.state.onDevices = async () => ({ status: 503 });
        releaseShutdown.resolve();
        yield* Fiber.join(shutdownFiber);

        const during503 = yield* service.list;
        expect(
          during503.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`)?.booted,
        ).toBe(true);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "ignores a late shutdown when an out-of-order stopped GET arrives after a newer running GET",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        const simX: HubSimulator = {
          id: RUNNING,
          name: "iPhone 17",
          version: "iOS 27.2",
          booted: true,
        };
        hub.state.simulators = [simX];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        yield* service.open({
          threadId: ThreadId.make("thread-x-ooo-initial"),
          hostId: host.id,
          deviceId: "ns:tkbgdh6fp4seo",
          platform: "ios",
        });

        const shutdownApplied = Promise.withResolvers<void>();
        const releaseShutdown = Promise.withResolvers<void>();
        hub.state.onShutdown = async () => {
          shutdownApplied.resolve();
          await releaseShutdown.promise;
        };

        const shutdownFiber = yield* Effect.forkChild(
          service.shutdown({
            hostId: host.id,
            deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
            platform: "ios",
          }),
        );
        yield* Effect.promise(() => shutdownApplied.promise);
        hub.state.onShutdown = undefined;

        // Start a GET that samples X stopped, and hold its response until AFTER a newer running GET.
        const stoppedGetEntered = Promise.withResolvers<void>();
        const releaseStoppedGet = Promise.withResolvers<void>();
        let holdStopped = true;
        hub.state.onDevices = async () => {
          if (holdStopped) {
            holdStopped = false;
            stoppedGetEntered.resolve();
            await releaseStoppedGet.promise;
            return { simulators: [{ ...simX, booted: false }] };
          }
          return undefined;
        };

        const stoppedListFiber = yield* Effect.forkChild(service.list);
        yield* Effect.promise(() => stoppedGetEntered.promise);

        // Boot X externally, attach a second thread, and complete a newer GET showing X running.
        hub.state.simulators = [{ ...simX, booted: true }];
        const attached = yield* service.open({
          threadId: ThreadId.make("thread-x-ooo-attach"),
          hostId: host.id,
          deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
          platform: "ios",
        });
        expect(attached.deviceId).toBe(`ns:tkbgdh6fp4seo:${RUNNING}`);
        expect(
          (yield* service.list).devices.find(
            (device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`,
          )?.booted,
        ).toBe(true);

        // Deliver the held stopped GET out of order, switch to 503, then release the stale shutdown.
        releaseStoppedGet.resolve();
        yield* Fiber.join(stoppedListFiber);

        hub.state.onDevices = async () => ({ status: 503 });
        releaseShutdown.resolve();
        yield* Fiber.join(shutdownFiber);

        const during503 = yield* service.list;
        expect(
          during503.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`)?.booted,
        ).toBe(true);
        expect(during503.sessions.map((session) => session.threadId)).toContain(
          ThreadId.make("thread-x-ooo-attach"),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live("does not resurrect or open a deleted simulator when a late boot response arrives", () =>
    Effect.gen(function* () {
      const { hub, world, host } = yield* namespaceFixture();
      world.macs = [{ ...verifyMac }];
      const simX: HubSimulator = {
        id: SHUT_DOWN,
        name: "iPhone 17",
        version: "iOS 27.2",
        booted: false,
      };
      const simY: HubSimulator = {
        id: RUNNING,
        name: "iPhone 17 Pro",
        version: "iOS 27.2",
        booted: true,
      };
      hub.state.simulators = [simX, simY];
      const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

      // Open Y first so the Mac is connected and lists both simulators.
      yield* service.open({
        threadId: ThreadId.make("thread-y-keeper"),
        hostId: host.id,
        deviceId: "ns:tkbgdh6fp4seo",
        platform: "ios",
      });

      const bootApplied = Promise.withResolvers<void>();
      const releaseBoot = Promise.withResolvers<void>();
      hub.state.onBoot = async () => {
        hub.state.simulators = [{ ...simX, booted: true }, simY];
        bootApplied.resolve();
        await releaseBoot.promise;
      };

      const openX = yield* Effect.forkChild(
        Effect.exit(
          service.open({
            threadId: ThreadId.make("thread-x-deleted"),
            hostId: host.id,
            deviceId: `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
            platform: "ios",
          }),
        ),
      );
      yield* Effect.promise(() => bootApplied.promise);
      hub.state.onBoot = undefined;

      // Healthy GET sees X running; then X is stopped and deleted externally, and a healthy GET
      // confirms only Y remains.
      expect(
        (yield* service.list).devices.find(
          (device) => device.id === `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
        )?.booted,
      ).toBe(true);

      hub.state.simulators = [simY];
      expect((yield* service.list).devices.map((device) => device.id)).toEqual([
        `ns:tkbgdh6fp4seo:${RUNNING}`,
      ]);

      // Switch inventory to 503 and release the stale boot response.
      hub.state.onDevices = async () => ({ status: 503 });
      releaseBoot.resolve();

      const outcome = yield* Fiber.join(openX);
      expect(Exit.isFailure(outcome)).toBe(true);

      const during503 = yield* service.list;
      expect(during503.devices.map((device) => device.id)).toEqual([`ns:tkbgdh6fp4seo:${RUNNING}`]);
      expect(during503.sessions.map((session) => session.deviceId)).toEqual([
        `ns:tkbgdh6fp4seo:${RUNNING}`,
      ]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
      ),
    ),
  );

  it.live(
    "reconciles a held stopped GET delivered right after a late shutdown acknowledgement",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        const simX: HubSimulator = {
          id: RUNNING,
          name: "iPhone 17",
          version: "iOS 27.2",
          booted: true,
        };
        hub.state.simulators = [simX];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        yield* service.open({
          threadId: ThreadId.make("thread-x-r10-1-init"),
          hostId: host.id,
          deviceId: "ns:tkbgdh6fp4seo",
          platform: "ios",
        });

        const shutdownApplied = Promise.withResolvers<void>();
        const releaseShutdown = Promise.withResolvers<void>();
        hub.state.onShutdown = async () => {
          shutdownApplied.resolve();
          await releaseShutdown.promise;
        };

        const shutdownFiber = yield* Effect.forkChild(
          service.shutdown({
            hostId: host.id,
            deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
            platform: "ios",
          }),
        );
        yield* Effect.promise(() => shutdownApplied.promise);
        hub.state.onShutdown = undefined;

        // Hold a GET that sampled X stopped until AFTER shutdown is released.
        const stoppedGetEntered = Promise.withResolvers<void>();
        const releaseStoppedGet = Promise.withResolvers<void>();
        let holdStopped = true;
        hub.state.onDevices = async () => {
          if (holdStopped) {
            holdStopped = false;
            stoppedGetEntered.resolve();
            await releaseStoppedGet.promise;
            return { simulators: [{ ...simX, booted: false }] };
          }
          return undefined;
        };

        const stoppedListFiber = yield* Effect.forkChild(service.list);
        yield* Effect.promise(() => stoppedGetEntered.promise);

        // Boot X externally, attach a second thread, and complete a newer GET showing X running.
        hub.state.simulators = [{ ...simX, booted: true }];
        yield* service.open({
          threadId: ThreadId.make("thread-x-r10-1-attach"),
          hostId: host.id,
          deviceId: `ns:tkbgdh6fp4seo:${RUNNING}`,
          platform: "ios",
        });
        expect(
          (yield* service.list).devices.find(
            (device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`,
          )?.booted,
        ).toBe(true);

        // Switch subsequent GETs to 503, release shutdown FIRST, then deliver the held stopped GET.
        hub.state.onDevices = async () => ({ status: 503 });
        releaseShutdown.resolve();
        yield* Fiber.join(shutdownFiber);

        releaseStoppedGet.resolve();
        yield* Fiber.join(stoppedListFiber);

        const during503 = yield* service.list;
        expect(
          during503.devices.find((device) => device.id === `ns:tkbgdh6fp4seo:${RUNNING}`)?.booted,
        ).toBe(true);
        expect(during503.sessions.map((session) => session.threadId)).toContain(
          ThreadId.make("thread-x-r10-1-attach"),
        );
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );

  it.live(
    "reconciles a held removal GET delivered right after a late boot acknowledgement before 503",
    () =>
      Effect.gen(function* () {
        const { hub, world, host } = yield* namespaceFixture();
        world.macs = [{ ...verifyMac }];
        const simX: HubSimulator = {
          id: SHUT_DOWN,
          name: "iPhone 17",
          version: "iOS 27.2",
          booted: false,
        };
        const simY: HubSimulator = {
          id: RUNNING,
          name: "iPhone 17 Pro",
          version: "iOS 27.2",
          booted: true,
        };
        hub.state.simulators = [simX, simY];
        const service = yield* DeviceService.makeWithHosts(new Map([[host.id, host]]));

        yield* service.open({
          threadId: ThreadId.make("thread-y-r10-2"),
          hostId: host.id,
          deviceId: "ns:tkbgdh6fp4seo",
          platform: "ios",
        });

        const bootApplied = Promise.withResolvers<void>();
        const releaseBoot = Promise.withResolvers<void>();
        hub.state.onBoot = async () => {
          hub.state.simulators = [{ ...simX, booted: true }, simY];
          bootApplied.resolve();
          await releaseBoot.promise;
        };

        const openX = yield* Effect.forkChild(
          Effect.exit(
            service.open({
              threadId: ThreadId.make("thread-x-r10-2"),
              hostId: host.id,
              deviceId: `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
              platform: "ios",
            }),
          ),
        );
        yield* Effect.promise(() => bootApplied.promise);
        hub.state.onBoot = undefined;

        // Healthy GET confirms X running.
        expect(
          (yield* service.list).devices.find(
            (device) => device.id === `ns:tkbgdh6fp4seo:${SHUT_DOWN}`,
          )?.booted,
        ).toBe(true);

        // Remove X externally and hold a complete GET containing only Y.
        hub.state.simulators = [simY];
        const removalGetEntered = Promise.withResolvers<void>();
        const releaseRemovalGet = Promise.withResolvers<void>();
        const postBootGetEntered = Promise.withResolvers<void>();
        const releasePostBootGet = Promise.withResolvers<void>();
        let phase = 0;
        hub.state.onDevices = async () => {
          phase += 1;
          if (phase === 1) {
            removalGetEntered.resolve();
            await releaseRemovalGet.promise;
            return { simulators: [simY] };
          }
          if (phase === 2) {
            postBootGetEntered.resolve();
            await releasePostBootGet.promise;
          }
          return { status: 503 };
        };

        const removalListFiber = yield* Effect.forkChild(service.list);
        yield* Effect.promise(() => removalGetEntered.promise);

        // Release boot FIRST; wait for post-boot refresh to enter; THEN deliver [Y] before 503.
        releaseBoot.resolve();
        yield* Effect.promise(() => postBootGetEntered.promise);

        releaseRemovalGet.resolve();
        yield* Fiber.join(removalListFiber);

        releasePostBootGet.resolve();
        const outcome = yield* Fiber.join(openX);
        expect(Exit.isFailure(outcome)).toBe(true);

        const during503 = yield* service.list;
        expect(during503.devices.map((device) => device.id)).toEqual([
          `ns:tkbgdh6fp4seo:${RUNNING}`,
        ]);
        expect(during503.sessions.map((session) => session.deviceId)).toEqual([
          `ns:tkbgdh6fp4seo:${RUNNING}`,
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          Layer.mergeAll(services, ServerSettings.layerTest({ enableDeviceSupport: true })),
        ),
      ),
  );
});
