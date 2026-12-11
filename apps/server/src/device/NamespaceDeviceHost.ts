/**
 * iOS Simulators on the Namespace Macs the server's `nsc` login reaches. Opening one starts the
 * device hub there over `nsc ssh` and forwards it with `nsc instance port-forward`. This host
 * never creates or destroys an instance; when one ends, its devices end here too.
 */
import {
  DeviceBootError,
  DeviceHostUnavailableError,
  DeviceOperationError,
  type DeviceHostSummary,
  type DevicePlatform,
  type DevicePlatformAvailability,
  type NamespaceDeviceHostConfig,
} from "@t3tools/contracts";
import { waitForHttpReady } from "@t3tools/shared/httpReadiness";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ProcessRunner from "../processRunner.ts";
import * as DeviceHost from "./DeviceHost.ts";
import { makeDeviceHubOperations } from "./DeviceHubOperations.ts";
import { ownerFor } from "./SshDeviceHost.ts";
import { quoteRemoteArg, remoteDeviceEnvironment, remoteDeviceScript } from "./sshDeviceScript.ts";

const LIST_TIMEOUT = Duration.seconds(30);
// Installing the hub on a fresh Mac runs npm there.
const START_TIMEOUT = Duration.minutes(20);
const STOP_TIMEOUT = Duration.seconds(45);
const RUN_TIMEOUT = Duration.minutes(2);
const FORWARD_TIMEOUT = Duration.seconds(15);
// The label an `ios-verify` run names its Mac by.
const DEFAULT_NAME_LABEL = "verify-ios";
// `nsc instance port-forward` dials the Mac's private interface, never its loopback.
const HUB_HOST = "0.0.0.0";

/** A device on a Namespace Mac: the Mac itself until it is opened, then each simulator on it. */
export type NamespaceDeviceId =
  | { readonly kind: "instance"; readonly instanceId: string }
  | { readonly kind: "simulator"; readonly instanceId: string; readonly udid: string };

export const formatNamespaceDeviceId = (id: NamespaceDeviceId) =>
  id.kind === "instance" ? `ns:${id.instanceId}` : `ns:${id.instanceId}:${id.udid}`;

export const parseNamespaceDeviceId = (value: string): NamespaceDeviceId | null => {
  const match = /^ns:([A-Za-z0-9_-]+)(?::([A-Za-z0-9-]+))?$/.exec(value);
  if (!match) return null;
  return match[2] === undefined
    ? { kind: "instance", instanceId: match[1]! }
    : { kind: "simulator", instanceId: match[1]!, udid: match[2] };
};

const NscInstance = Schema.Struct({
  cluster_id: Schema.String,
  labels: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  shape: Schema.optional(Schema.NullOr(Schema.Struct({ os: Schema.optional(Schema.String) }))),
});
const decodeNscList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.NullOr(Schema.Array(NscInstance))),
);

export interface NamespaceInstance {
  readonly instanceId: string;
  /** What the Device panel calls the Mac. */
  readonly name: string;
}

/** The running macOS instances `config` selects, from `nsc list -o json`. */
export const selectNamespaceInstances = (
  config: Pick<NamespaceDeviceHostConfig, "instanceId" | "labelFilter">,
  listed: ReadonlyArray<typeof NscInstance.Type>,
): ReadonlyArray<NamespaceInstance> => {
  const [filterKey, filterValue] = config.labelFilter?.split(/=(.*)/s) ?? [];
  return listed.flatMap((instance) => {
    const labels = instance.labels ?? {};
    if (instance.shape?.os !== "macos") return [];
    if (config.instanceId !== undefined && instance.cluster_id !== config.instanceId) return [];
    if (filterKey !== undefined) {
      const value = labels[filterKey];
      if (value === undefined || (filterValue !== undefined && value !== filterValue)) return [];
    }
    const label = labels[filterKey ?? DEFAULT_NAME_LABEL];
    return [
      {
        instanceId: instance.cluster_id,
        name: label ? `${label} (${instance.cluster_id})` : instance.cluster_id,
      },
    ];
  });
};

/** The local port `nsc instance port-forward` reports it listens on. */
export const parseListeningPort = (line: string) => {
  const match = /^Listening on 127\.0\.0\.1:(\d+)\s*$/.exec(line);
  return match ? Number(match[1]) : null;
};

/**
 * nsc exits 1 whatever failed and reports a remote command's own status after a banner, which
 * is cut off here so callers see only the remote command's output.
 */
export const splitNscStderr = (stderr: string) => {
  const banner = /\n?={10,}\r?\nFailed:/.exec(stderr);
  const status = /Process exited with status (\d+)/.exec(stderr);
  return {
    stderr: banner ? stderr.slice(0, banner.index) : stderr,
    remoteExitCode: status ? Number(status[1]) : null,
  };
};

export class NscError extends Schema.TaggedError<NscError>()("NscError", {
  reason: Schema.Literals(["missing", "signed_out", "failed"]),
  binary: Schema.String,
  command: Schema.String,
  /** nsc's own failure line; it never carries a remote command's output. */
  detail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "missing":
        return this.binary === "nsc"
          ? "nsc is not on the T3 server's PATH. Install the Namespace CLI there, or set its path for this host in Settings."
          : `nsc was not found at ${this.binary}. Fix its path for this host in Settings.`;
      case "signed_out":
        return "nsc on the T3 server is not logged in. Run `nsc login` there as the user the server runs as, then retry.";
      case "failed":
        return `nsc ${this.command} failed${this.detail ? `: ${this.detail}` : "."}`;
    }
  }
}
export const isNscError = Schema.is(NscError);

const nscFailureLine = (stderr: string) =>
  stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.startsWith("Failed:") && line.length > "Failed:".length)
    ?.slice("Failed:".length)
    .trim();

const Started = Schema.Struct({
  nodePath: Schema.String,
  hubPort: Schema.Int,
  hubToken: Schema.String,
  helpers: Schema.Struct({
    serveSimAxSettings: Schema.NullOr(Schema.String),
    serveSimCli: Schema.NullOr(Schema.String),
  }),
});
const decodeStarted = Schema.decodeUnknownEffect(Schema.fromJsonString(Started));

// Only lines the bootstrap script itself prints are shown; npm's output can carry credentials.
const SCRIPT_FAILURES = [
  "Node is missing from the non-interactive SSH PATH",
  "Node 22.12 or newer is required on the device host.",
  "npm is missing from the non-interactive SSH PATH.",
  "iOS needs macOS with Xcode and working xcrun simctl.",
  "Device hub did not become ready.",
  "Device hub exited before becoming ready.",
];

const runtimeVersion = (version: string) =>
  (/(\d+)(?:\.(\d+))?/.exec(version)?.slice(1) ?? []).map((part) => Number(part ?? 0));

/** The simulator opening a Mac shows: one already running, else the newest iPhone to boot. */
export const pickSimulator = (simulators: ReadonlyArray<DeviceHost.HostDevice>) => {
  const ios = simulators.filter((device) => device.platform === "ios" && !device.physical);
  const iphoneFirst = (left: DeviceHost.HostDevice, right: DeviceHost.HostDevice) =>
    Number(right.name.startsWith("iPhone")) - Number(left.name.startsWith("iPhone"));
  const running = ios.filter((device) => device.booted).sort(iphoneFirst);
  if (running[0]) return running[0];
  return [...ios].sort((left, right) => {
    const [leftMajor = 0, leftMinor = 0] = runtimeVersion(left.version);
    const [rightMajor = 0, rightMinor = 0] = runtimeVersion(right.version);
    return iphoneFirst(left, right) || rightMajor - leftMajor || rightMinor - leftMinor;
  })[0];
};

const HELPER_PATH = /^(\/vendor\/serve-sim\/helper\/)([^/]+)(\/.*)$/;

/**
 * Where a proxied hub request for a simulator goes on its Mac: clients name the simulator by its
 * id here, in the helper path or the `device` parameter, and the Mac's hub by its UDID.
 */
export const routeHubRequest = (hubPath: string, search: URLSearchParams) => {
  const helper = HELPER_PATH.exec(hubPath);
  let named: string | null;
  try {
    named = helper ? decodeURIComponent(helper[2]!) : search.get("device");
  } catch {
    return null;
  }
  const device = named === null ? null : parseNamespaceDeviceId(named);
  if (device?.kind !== "simulator") return null;
  const params = new URLSearchParams(search);
  if (params.has("device")) params.set("device", device.udid);
  const path = helper ? `${helper[1]}${encodeURIComponent(device.udid)}${helper[3]}` : hubPath;
  return {
    instanceId: device.instanceId,
    pathAndQuery: `${path}${params.size > 0 ? `?${params.toString()}` : ""}`,
  };
};

interface Connection {
  readonly scope: Scope.Closeable;
  readonly origin: string;
  readonly token: string;
  readonly nodePath: string;
  readonly helpers: DeviceHost.DeviceHostReady["helpers"];
  readonly bootLock: Semaphore.Semaphore;
  readonly hub: DeviceHost.DeviceOperations;
  /** Runs on this Mac, naming simulators by UDID. */
  readonly run: DeviceHost.DeviceHostReady["run"];
}

export const make = Effect.fn("NamespaceDeviceHost.make")(function* (
  config: NamespaceDeviceHostConfig,
) {
  const runner = yield* ProcessRunner.ProcessRunner;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const http = yield* HttpClient.HttpClient;
  const hostScope = yield* Scope.Scope;
  const owner = yield* ownerFor(config.id);
  const hostId = config.id;
  const binary = config.nscBinary ?? "nsc";

  // The latest `nsc list`: the instances that can be opened.
  let instances = new Map<string, NamespaceInstance>();
  const connections = new Map<string, Connection>();
  // Each opened Mac's simulators from its last good listing, by hub id. A Mac listed here
  // without a connection lost its forward; it keeps its devices while it reconnects.
  const listed = new Map<string, ReadonlyArray<DeviceHost.HostDevice>>();
  const listedSeq = new Map<string, number>();
  const powerOverrides = new Map<
    string,
    Map<
      string,
      {
        readonly booted: boolean;
        readonly opStart: number;
        readonly opEnd: number;
        readonly fallback?: DeviceHost.HostDevice;
      }
    >
  >();
  // Per-Mac, per-UDID power op start seq and complete-GET observation high-water marks.
  const powerHistory = new Map<
    string,
    Map<
      string,
      {
        lastOpStart: number;
        booted: number;
        stopped: number;
        absent: number;
      }
    >
  >();
  const locks = new Map<string, Semaphore.Semaphore>();
  const reconnecting = new Set<string>();
  // Macs whose remote hub was started, even before their forward is published, so stop() reaches them.
  const startedHubs = new Set<string>();
  // Bumped by every stop, so a connection that finishes afterwards closes instead of staying.
  let epoch = 0;
  let listStarts = 0;
  let publishedListStart = 0;
  let macListSeq = 0;
  let ready: DeviceHost.DeviceHostReady | null = null;
  let platforms: ReadonlyArray<DevicePlatformAvailability> = [];

  const unavailable = (reason: string, cause?: unknown) =>
    new DeviceHostUnavailableError({
      hostId,
      hostLabel: config.label,
      reason,
      ...(cause === undefined ? {} : { cause }),
    });
  const macName = (instanceId: string) => instances.get(instanceId)?.name ?? instanceId;

  /** Runs nsc; a nonzero exit is the caller's to read. */
  const nsc = (
    args: ReadonlyArray<string>,
    options: {
      readonly stdin?: string | undefined;
      readonly timeout: Duration.Input;
      readonly maxOutputBytes?: number | undefined;
    },
  ) =>
    runner
      .run({
        command: binary,
        args,
        timeout: options.timeout,
        ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
        ...(options.maxOutputBytes === undefined ? {} : { maxOutputBytes: options.maxOutputBytes }),
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new NscError({
              reason:
                cause._tag === "ProcessSpawnError" &&
                PlatformError.isPlatformError(cause.cause) &&
                cause.cause.reason._tag === "NotFound"
                  ? "missing"
                  : "failed",
              binary,
              command: args[0] ?? "",
              ...(cause._tag === "ProcessTimeoutError" ? { detail: "it timed out." } : {}),
              cause,
            }),
        ),
      );

  const nscFailure = (args: ReadonlyArray<string>, stderr: string) => {
    const detail = nscFailureLine(stderr);
    return new NscError({
      reason: /not logged in|nsc login/.test(stderr) ? "signed_out" : "failed",
      binary,
      command: args[0] ?? "",
      ...(detail === undefined ? {} : { detail }),
    });
  };

  let listInstancesSeq = 0;
  let publishedListInstancesSeq = 0;

  const listInstances = Effect.gen(function* () {
    const seq = ++listInstancesSeq;
    const args = ["list", "-o", "json"];
    const result = yield* nsc(args, { timeout: LIST_TIMEOUT }).pipe(
      Effect.flatMap((response) =>
        response.code !== 0
          ? Effect.fail(nscFailure(args, response.stderr))
          : decodeNscList(response.stdout.trim() || "null").pipe(
              Effect.mapError(
                (cause) =>
                  new NscError({
                    reason: "failed",
                    binary,
                    command: "list",
                    detail: "its output could not be read.",
                    cause,
                  }),
              ),
            ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          if (seq < publishedListInstancesSeq) return;
          publishedListInstancesSeq = seq;
          platforms = [
            { platform: "ios", available: true },
            {
              platform: "android",
              available: false,
              reason: "Namespace Macs run iOS Simulators only.",
            },
          ];
        }),
      ),
      Effect.tapError((error) =>
        Effect.sync(() => {
          if (seq < publishedListInstancesSeq) return;
          publishedListInstancesSeq = seq;
          platforms = (["ios", "android"] as const).map((platform) => ({
            platform,
            available: false,
            reason: error.message,
          }));
        }),
      ),
    );
    return selectNamespaceInstances(config, result ?? []);
  });

  const remoteCommand = (script: string) => [
    "sh",
    "-c",
    quoteRemoteArg(
      `export PATH="$HOME/.local/node/bin:$PATH"\n${remoteDeviceEnvironment}${script}`,
    ),
  ];

  const bootstrap = Effect.fn("NamespaceDeviceHost.bootstrap")(function* (
    instanceId: string,
    mode: "start" | "stop",
  ) {
    const args = [
      "ssh",
      "--disable-pty",
      instanceId,
      "--",
      ...remoteCommand(
        'command -v node >/dev/null 2>&1 || { echo "Node is missing from the non-interactive SSH PATH" >&2; exit 1; }; exec node',
      ),
    ];
    const result = yield* nsc(args, {
      stdin: remoteDeviceScript(owner, mode, HUB_HOST),
      timeout: mode === "start" ? START_TIMEOUT : STOP_TIMEOUT,
    });
    if (result.code === 0) return result.stdout;
    const { stderr, remoteExitCode } = splitNscStderr(result.stderr);
    if (remoteExitCode === null) return yield* nscFailure(args, result.stderr);
    yield* Effect.logWarning("Device support could not start on a Namespace Mac", {
      instanceId,
      remoteExitCode,
      stderr: stderr.slice(-2_000),
    });
    const known = stderr
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => SCRIPT_FAILURES.some((prefix) => line.startsWith(prefix)));
    return yield* new NscError({
      reason: "failed",
      binary,
      command: "ssh",
      detail:
        known ??
        `device support did not start on the Mac (exit code ${remoteExitCode}). The T3 server's log has its output.`,
    });
  });

  const runOn =
    (instanceId: string): DeviceHost.DeviceHostReady["run"] =>
    (command, args, options) =>
      nsc(
        [
          "ssh",
          "--disable-pty",
          instanceId,
          "--",
          ...remoteCommand(
            `cd "$HOME/.t3/device/hosts/${owner}" && exec ${[command, ...args].map(quoteRemoteArg).join(" ")}`,
          ),
        ],
        {
          stdin: options?.stdin,
          timeout: options?.timeoutMs ?? RUN_TIMEOUT,
          maxOutputBytes: options?.maxOutputBytes,
        },
      ).pipe(
        Effect.map((result) => {
          if (result.code === 0) return { stdout: result.stdout, stderr: result.stderr, code: 0 };
          const { stderr, remoteExitCode } = splitNscStderr(result.stderr);
          return {
            stdout: result.stdout,
            stderr: remoteExitCode === null ? result.stderr : stderr,
            code: remoteExitCode ?? result.code ?? 1,
          };
        }),
        Effect.catch((error) => Effect.succeed({ stdout: "", stderr: error.message, code: 127 })),
      );

  /** Spawns the port forward in `scope` and returns its local port once it listens. */
  const forwardPort = Effect.fn("NamespaceDeviceHost.forwardPort")(function* (
    instanceId: string,
    remotePort: number,
    scope: Scope.Scope,
  ) {
    const child = yield* spawner
      .spawn(
        ChildProcess.make(
          binary,
          ["instance", "port-forward", instanceId, "--target_port", String(remotePort)],
          { stdin: "pipe", stdout: "pipe", stderr: "pipe" },
        ),
      )
      .pipe(
        Effect.provideService(Scope.Scope, scope),
        Effect.mapError(
          (cause) =>
            new NscError({
              reason: cause.reason._tag === "NotFound" ? "missing" : "failed",
              binary,
              command: "instance port-forward",
              cause,
            }),
        ),
      );
    let stderr = "";
    yield* child.stderr.pipe(
      Stream.decodeText(),
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          stderr = (stderr + chunk).slice(-2_000);
        }),
      ),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    const listening = yield* Deferred.make<number>();
    // Read to the end: a full stdout pipe would stall the forward.
    yield* child.stdout.pipe(
      Stream.decodeText(),
      Stream.splitLines,
      Stream.runForEach((line) => {
        const port = parseListeningPort(line);
        return port === null ? Effect.void : Deferred.succeed(listening, port);
      }),
      Effect.ignore,
      Effect.forkIn(scope),
    );
    const forwardFailed = (detail = "it stopped before forwarding the hub's port.") =>
      new NscError({
        reason: /not logged in|nsc login/.test(stderr) ? "signed_out" : "failed",
        binary,
        command: "instance port-forward",
        detail: nscFailureLine(stderr) ?? detail,
      });
    const exited = child.exitCode.pipe(Effect.ignore);
    const localPort = yield* Deferred.await(listening).pipe(
      Effect.timeoutOption(FORWARD_TIMEOUT),
      Effect.raceFirst(exited.pipe(Effect.as(Option.none<number>()))),
    );
    if (Option.isNone(localPort)) return yield* forwardFailed();
    return { localPort: localPort.value, exited, forwardFailed };
  });

  const openConnection = Effect.fn("NamespaceDeviceHost.openConnection")(function* (
    instanceId: string,
    startedIn: number,
  ) {
    // Register before invoking ssh so a stop() that races with a cancelled start still stops it.
    startedHubs.add(instanceId);
    const remote = yield* decodeStarted(
      (yield* bootstrap(instanceId, "start")).trim().split(/\r?\n/).at(-1) ?? "",
    ).pipe(
      Effect.mapError(
        (cause) =>
          new NscError({
            reason: "failed",
            binary,
            command: "ssh",
            detail: "the Mac's device support answered with something T3 could not read.",
            cause,
          }),
      ),
    );
    if (ready === null || epoch !== startedIn) {
      startedHubs.delete(instanceId);
      yield* bootstrap(instanceId, "stop").pipe(Effect.ignore);
      return yield* unavailable(`${config.label} was stopped.`);
    }
    if (!instances.has(instanceId)) {
      startedHubs.delete(instanceId);
      return yield* unavailable(`The Namespace instance ${instanceId} is not running.`);
    }
    const scope = yield* Scope.fork(hostScope);
    return yield* Effect.gen(function* () {
      const forward = yield* forwardPort(instanceId, remote.hubPort, scope);
      const origin = `http://127.0.0.1:${forward.localPort}`;
      yield* waitForHttpReady({
        baseUrl: origin,
        path: "/readyz",
        timeoutMs: Duration.toMillis(FORWARD_TIMEOUT),
        probeTimeoutMs: 5_000,
        makeError: () => forward.forwardFailed("the forwarded device hub did not answer."),
      }).pipe(
        Effect.provideService(HttpClient.HttpClient, http),
        Effect.raceFirst(
          forward.exited.pipe(Effect.andThen(Effect.failSync(() => forward.forwardFailed()))),
        ),
      );
      if (ready === null || epoch !== startedIn) {
        if (startedHubs.delete(instanceId)) {
          yield* bootstrap(instanceId, "stop").pipe(Effect.ignore);
        }
        return yield* unavailable(`${config.label} was stopped.`);
      }
      if (!instances.has(instanceId)) {
        startedHubs.delete(instanceId);
        return yield* unavailable(`The Namespace instance ${instanceId} is not running.`);
      }
      const run = runOn(instanceId);
      const connection: Connection = {
        scope,
        origin,
        token: remote.hubToken,
        nodePath: remote.nodePath,
        helpers: remote.helpers,
        bootLock: Semaphore.makeUnsafe(1),
        run,
        hub: makeDeviceHubOperations({
          hostId,
          origin,
          token: remote.hubToken,
          http,
          run,
          platformAvailable: (platform) => Effect.succeed(platform === "ios"),
        }),
      };
      connections.set(instanceId, connection);
      // Every Namespace Mac runs one image, so the paths the newest one reports hold on each.
      if (ready) ready = { ...ready, nodePath: remote.nodePath, helpers: remote.helpers };
      // A forward that stops leaves the Mac's devices listed; the next listing reconnects.
      yield* forward.exited.pipe(
        Effect.andThen(
          Effect.suspend(() => {
            if (connections.get(instanceId) !== connection) return Effect.void;
            connections.delete(instanceId);
            return Scope.close(scope, Exit.void).pipe(Effect.forkIn(hostScope), Effect.asVoid);
          }),
        ),
        Effect.forkIn(scope),
      );
      return connection;
    }).pipe(
      Effect.onExit((exit) => (Exit.isSuccess(exit) ? Effect.void : Scope.close(scope, Exit.void))),
    );
  });

  /** The Mac's connection, made once however many callers ask at the same time. */
  const connect = (instanceId: string) =>
    Effect.suspend(() => {
      if (ready === null) return Effect.fail(unavailable(`${config.label} was stopped.`));
      const startedIn = epoch;
      let lock = locks.get(instanceId);
      if (!lock) {
        lock = Semaphore.makeUnsafe(1);
        locks.set(instanceId, lock);
      }
      return lock.withPermit(
        Effect.suspend(() => {
          if (ready === null || epoch !== startedIn)
            return Effect.fail(unavailable(`${config.label} was stopped.`));
          const current = connections.get(instanceId);
          if (current) return Effect.succeed(current);
          if (!instances.has(instanceId))
            return Effect.fail(unavailable(`The Namespace instance ${instanceId} is not running.`));
          return openConnection(instanceId, startedIn).pipe(
            Effect.mapError((error) =>
              error._tag === "DeviceHostUnavailableError"
                ? error
                : unavailable(`${macName(instanceId)}: ${error.message}`, error),
            ),
          );
        }),
      );
    });

  /** Closes this host's forward to a Mac. Its hub stays up for the next connection. */
  const disconnect = (instanceId: string) =>
    Effect.suspend(() => {
      const connection = connections.get(instanceId);
      connections.delete(instanceId);
      listed.delete(instanceId);
      listedSeq.delete(instanceId);
      powerOverrides.delete(instanceId);
      powerHistory.delete(instanceId);
      startedHubs.delete(instanceId);
      return connection ? Scope.close(connection.scope, Exit.void) : Effect.void;
    });

  const placeholderDevice = (instance: NamespaceInstance): DeviceHost.HostDevice => ({
    id: formatNamespaceDeviceId({ kind: "instance", instanceId: instance.instanceId }),
    platform: "ios",
    name: "iOS Simulator",
    version: instance.name,
    booted: false,
    physical: false,
  });

  const historyOf = (instanceId: string, udid: string) => {
    let mac = powerHistory.get(instanceId);
    if (!mac) {
      mac = new Map();
      powerHistory.set(instanceId, mac);
    }
    let entry = mac.get(udid);
    if (!entry) {
      entry = { lastOpStart: 0, booted: 0, stopped: 0, absent: 0 };
      mac.set(udid, entry);
    }
    return entry;
  };

  const isPowerOpSuperseded = (
    entry: {
      readonly lastOpStart: number;
      readonly booted: number;
      readonly stopped: number;
      readonly absent: number;
    },
    opStart: number,
    booted: boolean,
  ) => {
    if (opStart < entry.lastOpStart) return true;
    if (booted && entry.absent > opStart) return true;
    const seenTarget = booted ? entry.booted : entry.stopped;
    const seenOpposite = booted ? entry.stopped : entry.booted;
    return seenTarget > opStart && seenOpposite > seenTarget;
  };

  const reconcileRevokedOverride = (
    instanceId: string,
    udid: string,
    entry: { readonly booted: number; readonly stopped: number; readonly absent: number },
  ) => {
    const current = listed.get(instanceId);
    if (!current) return;
    const maxPresent = Math.max(entry.booted, entry.stopped);
    if (entry.absent > maxPresent) {
      listed.set(
        instanceId,
        current.filter((candidate) => candidate.id !== udid),
      );
    } else if (maxPresent > 0) {
      const booted = entry.booted >= entry.stopped;
      listed.set(
        instanceId,
        current.map((candidate) => (candidate.id === udid ? { ...candidate, booted } : candidate)),
      );
    }
  };

  const recordListed = (
    instanceId: string,
    seq: number,
    simulators: ReadonlyArray<DeviceHost.HostDevice>,
  ) => {
    if (!instances.has(instanceId)) return [];
    const seen = new Set<string>();
    for (const simulator of simulators) {
      seen.add(simulator.id);
      const entry = historyOf(instanceId, simulator.id);
      if (simulator.booted) {
        if (seq > entry.booted) entry.booted = seq;
      } else if (seq > entry.stopped) {
        entry.stopped = seq;
      }
    }
    const macHistory = powerHistory.get(instanceId);
    if (macHistory) {
      for (const [udid, entry] of macHistory) {
        if (!seen.has(udid) && seq > entry.absent) {
          entry.absent = seq;
        }
      }
    }
    // Re-check active overrides against the newly observed GET so concurrent GETs and power
    // acknowledgements converge to the same state regardless of delivery order.
    const overrides = powerOverrides.get(instanceId);
    if (overrides) {
      for (const [udid, override] of overrides) {
        const entry = macHistory?.get(udid);
        if (entry && isPowerOpSuperseded(entry, override.opStart, override.booted)) {
          overrides.delete(udid);
          reconcileRevokedOverride(instanceId, udid, entry);
        }
      }
      if (overrides.size === 0) powerOverrides.delete(instanceId);
    }
    if (seq < (listedSeq.get(instanceId) ?? 0)) return listed.get(instanceId) ?? simulators;
    const activeOverrides = powerOverrides.get(instanceId);
    const next: Array<DeviceHost.HostDevice> = [];
    for (const simulator of simulators) {
      const override = activeOverrides?.get(simulator.id);
      if (override && seq < override.opEnd) {
        next.push({ ...simulator, booted: override.booted });
        continue;
      }
      if (override) activeOverrides?.delete(simulator.id);
      next.push(simulator);
    }
    if (activeOverrides) {
      for (const [udid, override] of activeOverrides) {
        if (seq >= override.opEnd) {
          activeOverrides.delete(udid);
        } else if (!seen.has(udid) && override.booted && override.fallback) {
          next.push(override.fallback);
        }
      }
      if (activeOverrides.size === 0) powerOverrides.delete(instanceId);
    }
    listedSeq.set(instanceId, seq);
    listed.set(instanceId, next);
    return next;
  };

  /**
   * Records a simulator's acknowledged boot or shutdown without advancing the Mac's inventory
   * sequence, so an in-flight complete GET still updates siblings while preserving this power state.
   */
  const recordPowerState = (
    instanceId: string,
    startedIn: number,
    opStart: number,
    udid: string,
    booted: boolean,
    fallback?: DeviceHost.HostDevice,
  ) => {
    if (epoch !== startedIn || !instances.has(instanceId)) return;
    const entry = historyOf(instanceId, udid);
    if (isPowerOpSuperseded(entry, opStart, booted)) return;

    entry.lastOpStart = opStart;
    const opEnd = ++macListSeq;
    const bootedEntry = fallback === undefined ? undefined : { ...fallback, id: udid, booted };
    let overrides = powerOverrides.get(instanceId);
    if (!overrides) {
      overrides = new Map();
      powerOverrides.set(instanceId, overrides);
    }
    overrides.set(udid, {
      booted,
      opStart,
      opEnd,
      ...(bootedEntry ? { fallback: bootedEntry } : {}),
    });
    const current = listed.get(instanceId);
    if (!current) {
      if (booted && bootedEntry) listed.set(instanceId, [bootedEntry]);
      return;
    }
    if (current.some((candidate) => candidate.id === udid)) {
      listed.set(
        instanceId,
        current.map((candidate) => (candidate.id === udid ? { ...candidate, booted } : candidate)),
      );
    } else if (booted && bootedEntry) {
      listed.set(instanceId, [...current, bootedEntry]);
    }
  };

  const asHostDevice = (instanceId: string, simulator: DeviceHost.HostDevice) => ({
    ...simulator,
    id: formatNamespaceDeviceId({ kind: "simulator", instanceId, udid: simulator.id }),
    version: `${simulator.version} · ${macName(instanceId)}`,
  });

  /** The simulator as the Mac's hub knows it, from its last listing when it has one. */
  const hubDevice = (instanceId: string, udid: string, device: DeviceHost.HostDevice) => {
    const cached = listed.get(instanceId)?.find((candidate) => candidate.id === udid);
    if (cached) return cached;
    const suffix = ` · ${macName(instanceId)}`;
    const version = device.version.endsWith(suffix)
      ? device.version.slice(0, -suffix.length)
      : device.version;
    return { ...device, id: udid, version };
  };

  const listMac = Effect.fn("NamespaceDeviceHost.listMac")(function* (instance: NamespaceInstance) {
    const remembered = listed.get(instance.instanceId);
    const connection = connections.get(instance.instanceId);
    if (!connection && !remembered) {
      return {
        devices: [placeholderDevice(instance)],
        detail: undefined,
      };
    }
    if (!connection && !reconnecting.has(instance.instanceId)) {
      reconnecting.add(instance.instanceId);
      yield* connect(instance.instanceId).pipe(
        Effect.ignore,
        Effect.ensuring(Effect.sync(() => reconnecting.delete(instance.instanceId))),
        Effect.forkIn(hostScope),
      );
    }
    const seq = ++macListSeq;
    const fresh = connection
      ? yield* connection.hub.list.pipe(
          Effect.map((result) =>
            result.incompletePlatforms?.includes("ios") ? Option.none() : Option.some(result),
          ),
          Effect.orElseSucceed(() => Option.none()),
        )
      : Option.none();
    if (!instances.has(instance.instanceId)) {
      return { devices: [], detail: undefined };
    }
    if (Option.isSome(fresh)) {
      const simulators = recordListed(
        instance.instanceId,
        seq,
        fresh.value.devices.filter((device) => device.platform === "ios"),
      );
      const emptyDetail =
        simulators.length === 0
          ? `${instance.name} has no iOS Simulators. Create one there with Xcode or xcrun simctl create.`
          : undefined;
      return {
        devices: simulators.map((simulator) => asHostDevice(instance.instanceId, simulator)),
        detail: fresh.value.detail ?? emptyDetail,
      };
    }
    const latest = listed.get(instance.instanceId) ?? remembered ?? [];
    return {
      devices: latest.map((simulator) => asHostDevice(instance.instanceId, simulator)),
      detail: connection
        ? `Could not list the simulators on ${instance.name}; showing the last ones listed.`
        : `Reconnecting to ${instance.name}.`,
    };
  });

  const list: DeviceHost.DeviceOperations["list"] = Effect.gen(function* () {
    const listStart = ++listStarts;
    const running = yield* listInstances.pipe(
      // Readiness checks nsc again, and says what is wrong with it.
      Effect.tapError(() =>
        Effect.sync(() => {
          if (listStart >= publishedListStart) ready = null;
        }),
      ),
      Effect.mapError(
        (cause) => new DeviceOperationError({ operation: "list", reason: "request_failed", cause }),
      ),
    );
    if (listStart < publishedListStart) {
      return {
        devices: [...instances.values()].flatMap((instance) => {
          const cached = listed.get(instance.instanceId);
          return cached
            ? cached.map((simulator) => asHostDevice(instance.instanceId, simulator))
            : [placeholderDevice(instance)];
        }),
        detail: undefined,
      };
    }
    publishedListStart = listStart;
    instances = new Map(running.map((instance) => [instance.instanceId, instance]));
    const ended = [
      ...new Set([
        ...connections.keys(),
        ...listed.keys(),
        ...powerOverrides.keys(),
        ...powerHistory.keys(),
      ]),
    ].filter((instanceId) => !instances.has(instanceId));
    yield* Effect.forEach(
      ended,
      (instanceId) =>
        disconnect(instanceId).pipe(
          Effect.andThen(Effect.sync(() => void locks.delete(instanceId))),
        ),
      { discard: true },
    );
    const macs = yield* Effect.forEach(running, listMac, { concurrency: 4 });
    const details = macs.flatMap((mac) => (mac.detail ? [mac.detail] : []));
    return {
      devices: macs.flatMap((mac) => mac.devices),
      detail: details.length > 0 ? details.join("\n") : undefined,
    };
  }).pipe(Effect.withSpan("NamespaceDeviceHost.list"));

  const simulatorOf = (deviceId: string) => {
    const parsed = parseNamespaceDeviceId(deviceId);
    return parsed?.kind === "simulator" ? parsed : null;
  };

  const operationError = (operation: string) => (cause: unknown) =>
    new DeviceOperationError({ operation, reason: "request_failed", cause });

  const devices: DeviceHost.DeviceOperations = {
    list,
    boot: Effect.fn("NamespaceDeviceHost.boot")(function* (
      device: DeviceHost.HostDevice,
      context?: DeviceHost.DeviceOpenContext,
    ) {
      const parsed = parseNamespaceDeviceId(device.id);
      if (!parsed) {
        return yield* new DeviceBootError({
          hostId,
          deviceId: device.id,
          reason: "launch_failed",
          diagnostics: "This is not a Namespace Mac device. Open one from the device list.",
          cause: new Error("Not a Namespace device id"),
        });
      }
      const startedIn = epoch;
      const connection = yield* connect(parsed.instanceId);
      return yield* connection.bootLock.withPermit(
        Effect.gen(function* () {
          const seq = ++macListSeq;
          const listedResult = yield* connection.hub.list;
          const listComplete = !listedResult.incompletePlatforms?.includes("ios");
          const simulators = listComplete
            ? recordListed(
                parsed.instanceId,
                seq,
                listedResult.devices.filter((candidate) => candidate.platform === "ios"),
              )
            : (listed.get(parsed.instanceId) ?? []);
          if (parsed.kind === "simulator") {
            const existing = simulators.find((candidate) => candidate.id === parsed.udid);
            if (existing?.booted) {
              yield* connection.hub.attach(existing);
              return formatNamespaceDeviceId({ ...parsed, udid: existing.id });
            }
            const target = existing ?? hubDevice(parsed.instanceId, parsed.udid, device);
            const opStart = ++macListSeq;
            historyOf(parsed.instanceId, target.id);
            const booted = yield* connection.hub.boot(target, context);
            recordPowerState(parsed.instanceId, startedIn, opStart, booted, true, target);
            return formatNamespaceDeviceId({ ...parsed, udid: booted });
          }
          const simulator = pickSimulator(simulators);
          if (!simulator) {
            return yield* new DeviceBootError({
              hostId,
              deviceId: device.id,
              reason: "launch_failed",
              diagnostics:
                !listComplete && listedResult.detail
                  ? listedResult.detail
                  : `${macName(parsed.instanceId)} has no iOS Simulators. Create one there with Xcode or xcrun simctl create.`,
              cause: new Error(
                !listComplete ? "Incomplete iOS device listing" : "No iOS Simulators",
              ),
            });
          }
          // A running simulator, such as the one an ios-verify run drives, is attached as it is.
          if (simulator.booted) {
            yield* connection.hub.attach(simulator);
            return formatNamespaceDeviceId({
              kind: "simulator",
              instanceId: parsed.instanceId,
              udid: simulator.id,
            });
          }
          const opStart = ++macListSeq;
          historyOf(parsed.instanceId, simulator.id);
          const udid = yield* connection.hub.boot(simulator, context);
          recordPowerState(parsed.instanceId, startedIn, opStart, udid, true, simulator);
          return formatNamespaceDeviceId({
            kind: "simulator",
            instanceId: parsed.instanceId,
            udid,
          });
        }),
      );
    }),
    attach: (device) => {
      const simulator = simulatorOf(device.id);
      if (!simulator) return Effect.void;
      return connect(simulator.instanceId).pipe(
        Effect.mapError(operationError("open")),
        Effect.flatMap((connection) =>
          connection.hub.attach(hubDevice(simulator.instanceId, simulator.udid, device)),
        ),
      );
    },
    // Powers off a simulator only. A Mac's own id ends this host's forward to it, never the Mac.
    shutdown: (device) =>
      Effect.suspend(() => {
        const parsed = parseNamespaceDeviceId(device.id);
        if (!parsed) return Effect.void;
        if (parsed.kind === "instance") return disconnect(parsed.instanceId);
        if (!instances.has(parsed.instanceId)) return Effect.void;
        const startedIn = epoch;
        return connect(parsed.instanceId).pipe(
          Effect.mapError(operationError("shutdown")),
          Effect.flatMap((connection) => {
            const opStart = ++macListSeq;
            return connection.hub.shutdown({ id: parsed.udid, platform: device.platform }).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  recordPowerState(parsed.instanceId, startedIn, opStart, parsed.udid, false);
                }),
              ),
            );
          }),
        );
      }),
    screenshot: (device) => {
      const simulator = simulatorOf(device.id);
      if (!simulator)
        return Effect.fail(
          operationError("screenshot")(new Error("Open the Mac's simulator first.")),
        );
      return connect(simulator.instanceId).pipe(
        Effect.mapError(operationError("screenshot")),
        Effect.flatMap((connection) =>
          connection.hub.screenshot(hubDevice(simulator.instanceId, simulator.udid, device)),
        ),
      );
    },
    resolveDevice: (deviceId, hostDevices) => {
      const parsed = parseNamespaceDeviceId(deviceId);
      if (parsed?.kind !== "instance") return undefined;
      const simulators = hostDevices.filter((candidate) => {
        const candidateId = parseNamespaceDeviceId(candidate.id);
        return (
          candidateId?.kind === "simulator" &&
          candidateId.instanceId === parsed.instanceId &&
          candidate.platform === "ios"
        );
      });
      return pickSimulator(simulators);
    },
    endsDevices: true,
  };

  /** Runs where the simulator an argument names lives, with that argument as its UDID. */
  const run: DeviceHost.DeviceHostReady["run"] = (command, args, options) => {
    const target = args.map(simulatorOf).find((simulator) => simulator !== null);
    if (!target)
      return Effect.succeed({
        stdout: "",
        stderr: "Namespace Macs run commands only for one of their simulators.",
        code: 127,
      });
    return connect(target.instanceId).pipe(
      Effect.flatMap((connection) =>
        connection.run(
          command,
          args.map((arg) => simulatorOf(arg)?.udid ?? arg),
          options,
        ),
      ),
      Effect.catch((error) => Effect.succeed({ stdout: "", stderr: error.message, code: 127 })),
    );
  };

  const upstream: NonNullable<DeviceHost.DeviceHostReady["upstream"]> = (hubPath, search) =>
    Effect.sync(() => {
      const route = routeHubRequest(hubPath, search);
      const connection = route && connections.get(route.instanceId);
      if (!route || !connection) return null;
      return {
        url: `${connection.origin}${route.pathAndQuery}`,
        headers: { authorization: `Bearer ${connection.token}` },
        protocols: [],
      };
    });

  const ensureReady: DeviceHost.DeviceHost["Service"]["ensureReady"] = Effect.fn(
    "NamespaceDeviceHost.ensureReady",
  )(function* () {
    if (ready) return ready;
    yield* listInstances.pipe(
      Effect.mapError(
        (cause) =>
          new DeviceHost.DeviceHostError({ hostId, step: "listing Namespace instances", cause }),
      ),
    );
    const activeConnection = [...connections.values()].at(-1);
    ready = {
      nodePath: activeConnection?.nodePath ?? "node",
      hub: { origin: "https://namespace.so" },
      devices,
      upstream,
      run,
      helpers: activeConnection?.helpers ?? { serveSimAxSettings: null, serveSimCli: null },
    };
    return ready;
  });

  const stop = Effect.gen(function* () {
    epoch++;
    ready = null;
    const opened = [...new Set([...connections.keys(), ...startedHubs])];
    startedHubs.clear();
    powerOverrides.clear();
    powerHistory.clear();
    yield* Effect.forEach([...new Set([...opened, ...listed.keys()])], disconnect, {
      discard: true,
    });
    // Stops this host's hub on each Mac it reached; the Macs and their simulators keep running.
    yield* Effect.forEach(
      opened.filter((instanceId) => instances.has(instanceId)),
      (instanceId) => bootstrap(instanceId, "stop").pipe(Effect.ignore),
      { discard: true, concurrency: 4 },
    );
  });
  yield* Effect.addFinalizer(() => stop);

  const platformAvailability = (platform: DevicePlatform) =>
    listInstances.pipe(
      Effect.ignore,
      Effect.map(
        (): DevicePlatformAvailability =>
          platforms.find((candidate) => candidate.platform === platform) ?? {
            platform,
            available: false,
          },
      ),
    );

  const summary: Effect.Effect<DeviceHostSummary> = Effect.sync(() => ({
    id: hostId,
    label: config.label,
    kind: "namespace" as const,
    platforms,
    // Each Mac installs the hub the first time one of its devices opens.
    hubInstalled: true,
    agentDeviceInstalled: false,
  }));

  return DeviceHost.DeviceHost.of({
    id: hostId,
    label: config.label,
    summary,
    platformAvailability,
    ensureReady,
    ensureAgentReady: Effect.fn("NamespaceDeviceHost.ensureAgentReady")(function* (onPhase) {
      return { ...(yield* ensureReady(onPhase)), agentDevice: null };
    }),
    current: Effect.sync(() => ready),
    stopAgent: Effect.void,
    stop,
  });
});
