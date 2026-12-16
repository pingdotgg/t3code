import * as NodeNet from "node:net";

import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { isLocalLoopbackHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export const DEFAULT_TAILSCALE_SERVE_PORT = 443;
const TAILSCALE_STATUS_TIMEOUT = Duration.millis(3_500);
/**
 * How long a probe killed on timeout gets to exit after SIGTERM before its
 * process group is SIGKILLed. Without it the spawner never escalates, so a group
 * member that ignores SIGTERM outlives the call. Short because the timeout error
 * only surfaces once cleanup finishes, and a healthy `tailscale` exits at once.
 */
const TAILSCALE_KILL_GRACE = Duration.millis(500);
const TAILSCALE_SERVE_TIMEOUT = Duration.seconds(10);
const TAILSCALE_PROBE_TIMEOUT = Duration.millis(2_500);

const TailscaleCommandContext = {
  executable: Schema.Literal("tailscale"),
  subcommand: Schema.Literals(["status", "serve", "debug"]),
  argumentCount: Schema.Number,
};

/**
 * Failure kinds we can name without quoting the CLI. Anything unrecognized
 * becomes "unknown" rather than falling back to raw text — stderr can contain
 * auth keys (`tskey-…`) and node names, and these labels are logged.
 */
export const TailscaleStderrDiagnostic = Schema.Literals([
  "no-existing-handler",
  "not-logged-in",
  "not-running",
  "permission-denied",
  "unsupported-target",
  "unknown",
]);
export type TailscaleStderrDiagnostic = typeof TailscaleStderrDiagnostic.Type;

const STDERR_DIAGNOSTIC_PATTERNS: ReadonlyArray<
  readonly [RegExp, Exclude<TailscaleStderrDiagnostic, "unknown">]
> = [
  [/handler does not exist/i, "no-existing-handler"],
  [/not logged in|logged out|needs? login/i, "not-logged-in"],
  // Only answers that confirm no daemon; a dial can also fail for want of permission.
  [
    /doesn't appear to be running|tailscaled\.service not running|tailscale is stopped|failed to connect to local tailscale[\s\S]*(connection refused|no such file or directory)/i,
    "not-running",
  ],
  [/permission denied|access denied|must be root|operation not permitted/i, "permission-denied"],
  // The macOS apps, and tailscaled without SO_MARK, proxy only to localhost, 127.0.0.1 and ::1.
  [/doesn't support connecting to remote destinations/i, "unsupported-target"],
];

const stderrDiagnosticOf = (stderr: string): TailscaleStderrDiagnostic | undefined => {
  if (stderr.trim().length === 0) {
    return undefined;
  }
  return STDERR_DIAGNOSTIC_PATTERNS.find(([pattern]) => pattern.test(stderr))?.[1] ?? "unknown";
};

export class TailscaleCommandSpawnError extends Schema.TaggedError<
  TailscaleCommandSpawnError,
  { readonly brand: unique symbol }
>()("TailscaleCommandSpawnError", {
  ...TailscaleCommandContext,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to spawn tailscale ${this.subcommand}.`;
  }
}

class TailscaleCommandOutputError extends Schema.TaggedError<
  TailscaleCommandOutputError,
  { readonly brand: unique symbol }
>()("TailscaleCommandOutputError", {
  ...TailscaleCommandContext,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Failed to read output from tailscale ${this.subcommand}.`;
  }
}

export class TailscaleCommandExitError extends Schema.TaggedError<
  TailscaleCommandExitError,
  { readonly brand: unique symbol }
>()("TailscaleCommandExitError", {
  ...TailscaleCommandContext,
  exitCode: Schema.Number,
  stdoutLength: Schema.optional(Schema.Number),
  stderrLength: Schema.Number,
  stderrDiagnostic: Schema.optional(TailscaleStderrDiagnostic),
}) {
  override get message(): string {
    return `tailscale ${this.subcommand} exited with code ${this.exitCode}.`;
  }
}

export class TailscaleCommandTimeoutError extends Schema.TaggedError<
  TailscaleCommandTimeoutError,
  { readonly brand: unique symbol }
>()("TailscaleCommandTimeoutError", {
  ...TailscaleCommandContext,
  timeoutMs: Schema.Number,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `tailscale ${this.subcommand} timed out after ${this.timeoutMs}ms.`;
  }
}

export type TailscaleCommandError =
  | TailscaleCommandSpawnError
  | TailscaleCommandOutputError
  | TailscaleCommandExitError
  | TailscaleCommandTimeoutError;

export class TailscaleStatusParseError extends Schema.TaggedError<
  TailscaleStatusParseError,
  { readonly brand: unique symbol }
>()("TailscaleStatusParseError", { cause: Schema.Defect() }) {
  override get message(): string {
    return "Failed to decode tailscale status JSON.";
  }
}

const TailscaleStatusSelf = Schema.Struct({
  DNSName: Schema.optional(Schema.Unknown),
  TailscaleIPs: Schema.optional(Schema.Unknown),
  CapMap: Schema.optional(Schema.Unknown),
});

const TailscaleStatusJson = Schema.Struct({
  BackendState: Schema.optional(Schema.Unknown),
  Self: Schema.optional(TailscaleStatusSelf),
});

export type TailscaleStatusJson = typeof TailscaleStatusJson.Type;

export interface TailscaleStatus {
  /**
   * `tailscale down` keeps `Self` from the last netmap, so the DNS name alone
   * does not mean the tailnet is reachable. `null` when the CLI omits BackendState.
   */
  readonly running: boolean | null;
  readonly magicDnsName: string | null;
  readonly tailnetIpv4Addresses: readonly string[];
  /**
   * `tailscale serve --https` needs the `https` capability, which the control
   * plane grants once the tailnet enables HTTPS certificates. `null` when the
   * CLI reports no capability map (older CLI), so callers still attempt serve.
   */
  readonly httpsServeEnabled: boolean | null;
}

const collectStdout = <E>(stream: Stream.Stream<Uint8Array, E>): Effect.Effect<string, E> =>
  stream.pipe(
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (acc, chunk) => acc + chunk,
    ),
  );

const collectStderr = collectStdout;

/**
 * `tailscale` is optional, and a machine without it fails every probe the same way. Remember the
 * missing executable for a while so a background poll does not spawn and fail on each pass.
 */
const MISSING_EXECUTABLE_NEGATIVE_CACHE_MS = 5 * 60_000;

interface MissingExecutableCacheEntry {
  readonly pathEnv: string;
  readonly expiresAtMs: number;
  readonly cause: unknown;
}

const missingExecutableCache = new WeakMap<object, MissingExecutableCacheEntry>();

function isMissingExecutableCause(cause: unknown): boolean {
  if (PlatformError.isPlatformError(cause)) {
    return cause.reason._tag === "NotFound" && cause.reason.module === "ChildProcess";
  }
  return (
    cause instanceof Error && "code" in cause && (cause as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function readMissingExecutableCache(
  spawner: object,
  pathEnv: string,
  now: number,
): MissingExecutableCacheEntry | undefined {
  const cached = missingExecutableCache.get(spawner);
  if (cached === undefined) return undefined;
  if (cached.pathEnv !== pathEnv || now >= cached.expiresAtMs) {
    missingExecutableCache.delete(spawner);
    return undefined;
  }
  return cached;
}

function forgetMissingExecutable(spawner: object): void {
  missingExecutableCache.delete(spawner);
}

function recordSpawnFailure(spawner: object, pathEnv: string, cause: unknown, now: number): void {
  if (!isMissingExecutableCause(cause)) {
    // A binary that exists but failed differently may recover; probe it next time.
    forgetMissingExecutable(spawner);
    return;
  }
  missingExecutableCache.set(spawner, {
    pathEnv,
    expiresAtMs: now + MISSING_EXECUTABLE_NEGATIVE_CACHE_MS,
    cause,
  });
}

interface TailscaleSpawnOptions {
  readonly bypassMissingExecutableCache?: boolean;
  /** How long the read may take; Serve status can be slower than a status probe. */
  readonly timeout?: Duration.Duration;
}

/**
 * A missing executable is an expected answer for a background probe, not a failure: the caller
 * decides whether to surface it.
 */
type TailscaleMissingExecutableResult = {
  readonly _tag: "missingExecutable";
  readonly error: TailscaleCommandSpawnError;
  readonly cached: boolean;
};

type TailscaleSpawnResult =
  | { readonly _tag: "spawned"; readonly child: ChildProcessSpawner.ChildProcessHandle }
  | TailscaleMissingExecutableResult;

type TailscaleOutputResult =
  | { readonly _tag: "output"; readonly stdout: string }
  | TailscaleMissingExecutableResult;

const tailscaleCommandContext = (
  subcommand: "status" | "serve" | "debug",
  args: readonly string[],
) => ({
  executable: "tailscale" as const,
  subcommand,
  argumentCount: args.length,
});

/**
 * Spawns `tailscale` through the negative cache that remembers a missing executable, wrapping every
 * failure as `TailscaleCommandSpawnError`. Untraced so the caller's span stays the only one.
 */
const spawnTailscale = Effect.fnUntraced(function* (
  commandContext: ReturnType<typeof tailscaleCommandContext>,
  args: readonly string[],
  options?: TailscaleSpawnOptions,
): Effect.fn.Return<
  TailscaleSpawnResult,
  TailscaleCommandSpawnError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const environment = yield* HostProcess.Environment;
  const pathEnv = environment.PATH ?? "";
  const now = yield* Clock.currentTimeMillis;
  const bypassCache = options?.bypassMissingExecutableCache === true;
  // The negative cache only protects background read probes. A user-triggered command must dial
  // again: installing the binary into an existing PATH directory does not change PATH, so the
  // cache key cannot notice the install and would otherwise fail for the full 5 minutes.
  const cached = bypassCache ? undefined : readMissingExecutableCache(spawner, pathEnv, now);
  if (cached !== undefined) {
    return {
      _tag: "missingExecutable" as const,
      error: new TailscaleCommandSpawnError({ ...commandContext, cause: cached.cause }),
      cached: true,
    };
  }
  const handleSpawnFailure = (cause: unknown) => {
    recordSpawnFailure(spawner, pathEnv, cause, now);
    // A background probe treats a missing binary as an answer, so its span stays a success.
    // An explicit command keeps failing: the user asked for it and must see why it did not run.
    if (!bypassCache && isMissingExecutableCause(cause)) {
      return Effect.succeed({
        _tag: "missingExecutable" as const,
        error: new TailscaleCommandSpawnError({ ...commandContext, cause }),
        cached: false,
      });
    }
    return Effect.fail(new TailscaleCommandSpawnError({ ...commandContext, cause }));
  };
  return yield* spawner
    .spawn(
      ChildProcess.make(commandContext.executable, [...args], {
        forceKillAfter: TAILSCALE_KILL_GRACE,
      }),
    )
    .pipe(
      Effect.tap(() => Effect.sync(() => forgetMissingExecutable(spawner))),
      Effect.map((child): TailscaleSpawnResult => ({ _tag: "spawned" as const, child })),
      Effect.catch(handleSpawnFailure),
      // Spawning can also fail as a defect rather than a typed error - a
      // non-directory entry on PATH makes node throw ENOTDIR synchronously.
      // `catch` never sees that, so it would escape as an uncaught error.
      Effect.catchDefect(handleSpawnFailure),
    );
});

const decodeTailscaleStatusJson = Schema.decodeEffect(Schema.fromJsonString(TailscaleStatusJson));

function normalizeMagicDnsName(status: TailscaleStatusJson): string | null {
  const dnsName = status.Self?.DNSName;
  if (typeof dnsName !== "string") {
    return null;
  }

  const normalized = dnsName.trim().replace(/\.$/u, "");
  return normalized.length > 0 ? normalized : null;
}

export function isTailscaleIpv4Address(address: string): boolean {
  if (!NodeNet.isIPv4(address)) return false;
  const [first, second] = address.split(".", 2).map(Number);
  return first === 100 && second !== undefined && second >= 64 && second <= 127;
}

export const parseTailscaleStatus = (
  rawStatusJson: string,
): Effect.Effect<TailscaleStatus, TailscaleStatusParseError> =>
  decodeTailscaleStatusJson(rawStatusJson).pipe(
    Effect.mapError((cause) => new TailscaleStatusParseError({ cause })),
    Effect.map((parsed) => {
      const rawIps = parsed.Self?.TailscaleIPs;
      const tailnetIpv4Addresses: Array<string> = [];
      if (Array.isArray(rawIps)) {
        for (const address of rawIps) {
          if (typeof address === "string" && isTailscaleIpv4Address(address)) {
            tailnetIpv4Addresses.push(address);
          }
        }
      }

      const capMap = parsed.Self?.CapMap;
      return {
        running: parsed.BackendState === undefined ? null : parsed.BackendState === "Running",
        magicDnsName: normalizeMagicDnsName(parsed),
        tailnetIpv4Addresses,
        httpsServeEnabled:
          typeof capMap === "object" && capMap !== null && !Array.isArray(capMap)
            ? Object.hasOwn(capMap, "https")
            : null,
      };
    }),
  );

const readTailscaleOutput = Effect.fn("tailscale.readTailscaleOutput")(function* (
  subcommand: "status" | "serve" | "debug",
  args: readonly string[],
  options?: TailscaleSpawnOptions,
): Effect.fn.Return<
  TailscaleOutputResult,
  TailscaleCommandError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  const timeout = options?.timeout ?? TAILSCALE_STATUS_TIMEOUT;
  const commandContext = tailscaleCommandContext(subcommand, args);
  return yield* Effect.gen(function* () {
    const spawned = yield* spawnTailscale(commandContext, args, options);
    // A missing executable is an expected background answer, so the span stays a success; the
    // caller unwraps the error only when it actually needs the output.
    if (spawned._tag === "missingExecutable") {
      yield* Effect.annotateCurrentSpan({
        "tailscale.unavailable": "missing-executable",
        "tailscale.negativeCacheHit": spawned.cached,
      });
      return spawned;
    }
    const child = spawned.child;
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectStdout(child.stdout),
        collectStderr(child.stderr),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.mapError((cause) => new TailscaleCommandOutputError({ ...commandContext, cause })),
    );
    if (exitCode !== 0) {
      return yield* new TailscaleCommandExitError({
        ...commandContext,
        exitCode,
        stdoutLength: stdout.length,
        stderrLength: stderr.length,
        ...(stderrDiagnosticOf(stderr) !== undefined
          ? { stderrDiagnostic: stderrDiagnosticOf(stderr) }
          : {}),
      });
    }
    return { _tag: "output" as const, stdout };
  }).pipe(
    Effect.scoped,
    Effect.timeout(timeout),
    Effect.catchTags({
      TimeoutError: (cause) =>
        Effect.fail(
          new TailscaleCommandTimeoutError({
            ...commandContext,
            timeoutMs: Duration.toMillis(timeout),
            cause,
          }),
        ),
    }),
  );
});

/** Restores the plain stdout/error contract the public readers expose. */
const unwrapTailscaleOutput = (
  result: TailscaleOutputResult,
): Effect.Effect<string, TailscaleCommandSpawnError> =>
  result._tag === "output" ? Effect.succeed(result.stdout) : Effect.fail(result.error);

const readStatus = (options?: TailscaleSpawnOptions) =>
  readTailscaleOutput("status", ["status", "--json"], options).pipe(
    Effect.flatMap(unwrapTailscaleOutput),
    Effect.flatMap(parseTailscaleStatus),
  );

export const readTailscaleStatus = readStatus();
export const readFreshTailscaleStatus = readStatus({ bypassMissingExecutableCache: true });

const TailscaleExitNodeJson = Schema.Struct({
  ExitNodeStatus: Schema.optional(Schema.Struct({ Online: Schema.optional(Schema.Unknown) })),
  Peer: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        ExitNode: Schema.optional(Schema.Unknown),
        HostName: Schema.optional(Schema.Unknown),
        DNSName: Schema.optional(Schema.Unknown),
      }),
    ),
  ),
});

const decodeTailscaleExitNodeJson = Schema.decodeEffect(
  Schema.fromJsonString(TailscaleExitNodeJson),
);

export interface TailscaleExitNode {
  readonly name: string | null;
  readonly online: boolean;
}

/**
 * `ExitNodeStatus` is present only while an exit node is in use, but it has no
 * name. The name comes from the peer marked `ExitNode: true`.
 */
const parseTailscaleExitNode = (
  rawStatusJson: string,
): Effect.Effect<TailscaleExitNode | null, TailscaleStatusParseError> =>
  decodeTailscaleExitNodeJson(rawStatusJson).pipe(
    Effect.mapError((cause) => new TailscaleStatusParseError({ cause })),
    Effect.map((parsed) => {
      if (parsed.ExitNodeStatus === undefined) return null;
      const peer = Object.values(parsed.Peer ?? {}).find(
        (candidate) => candidate.ExitNode === true,
      );
      // The DNS label is the tailnet machine name; HostName is the OS name and ignores renames.
      const dnsLabel = typeof peer?.DNSName === "string" ? (peer.DNSName.split(".")[0] ?? "") : "";
      const hostName = typeof peer?.HostName === "string" ? peer.HostName.trim() : "";
      return {
        name: dnsLabel || hostName || null,
        online: parsed.ExitNodeStatus.Online === true,
      };
    }),
  );

export const readTailscaleExitNode = readTailscaleOutput("status", ["status", "--json"]).pipe(
  Effect.flatMap(unwrapTailscaleOutput),
  Effect.flatMap(parseTailscaleExitNode),
);

const TailscalePrefsJson = Schema.Struct({
  RunSSH: Schema.optional(Schema.Unknown),
  WantRunning: Schema.optional(Schema.Unknown),
});

const decodeTailscalePrefsJson = Schema.decodeEffect(Schema.fromJsonString(TailscalePrefsJson));

/**
 * `tailscale status --json` does not report this for the local node. `tailscale
 * down` clears WantRunning but keeps RunSSH, so check both.
 */
const parseTailscaleSshEnabled = (
  rawPrefsJson: string,
): Effect.Effect<boolean, TailscaleStatusParseError> =>
  decodeTailscalePrefsJson(rawPrefsJson).pipe(
    Effect.mapError((cause) => new TailscaleStatusParseError({ cause })),
    Effect.map((prefs) => prefs.RunSSH === true && prefs.WantRunning !== false),
  );

export const readTailscaleSshEnabled = readTailscaleOutput("debug", ["debug", "prefs"]).pipe(
  Effect.flatMap(unwrapTailscaleOutput),
  Effect.flatMap(parseTailscaleSshEnabled),
);

export function buildTailscaleHttpsBaseUrl(input: {
  readonly magicDnsName: string;
  readonly servePort?: number;
}): string {
  const url = new URL(`https://${input.magicDnsName}`);
  const servePort = input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT;
  if (servePort !== DEFAULT_TAILSCALE_SERVE_PORT) {
    url.port = String(servePort);
  }
  url.pathname = "/";
  return url.toString();
}

const runTailscaleCommand = Effect.fn("tailscale.runTailscaleCommand")(function* (
  args: readonly string[],
  timeoutInput: Duration.Input,
): Effect.fn.Return<void, TailscaleCommandError, ChildProcessSpawner.ChildProcessSpawner> {
  const timeout = Duration.fromInputUnsafe(timeoutInput);
  const commandContext = tailscaleCommandContext("serve", args);
  return yield* Effect.gen(function* () {
    const spawned = yield* spawnTailscale(commandContext, args, {
      bypassMissingExecutableCache: true,
    });
    // Bypassing the cache keeps the original failure semantics for explicit commands.
    if (spawned._tag === "missingExecutable") return yield* spawned.error;
    const child = spawned.child;
    // An unread stdout pipe fills on a long success summary and blocks the child before it exits.
    const [, stderr, exitCode] = yield* Effect.all(
      [
        Stream.runDrain(child.stdout),
        collectStderr(child.stderr),
        child.exitCode.pipe(Effect.map(Number)),
      ],
      { concurrency: "unbounded" },
    ).pipe(
      Effect.mapError((cause) => new TailscaleCommandOutputError({ ...commandContext, cause })),
    );
    if (exitCode !== 0) {
      return yield* new TailscaleCommandExitError({
        ...commandContext,
        exitCode,
        stderrLength: stderr.length,
        ...(stderrDiagnosticOf(stderr) !== undefined
          ? { stderrDiagnostic: stderrDiagnosticOf(stderr) }
          : {}),
      });
    }
  }).pipe(
    Effect.scoped,
    Effect.timeout(timeout),
    Effect.catchTags({
      TimeoutError: (cause) =>
        Effect.fail(
          new TailscaleCommandTimeoutError({
            ...commandContext,
            timeoutMs: Duration.toMillis(timeout),
            cause,
          }),
        ),
    }),
  );
});

export class TailscaleServeHttpsDisabledError extends Schema.TaggedError<
  TailscaleServeHttpsDisabledError,
  { readonly brand: unique symbol }
>()("TailscaleServeHttpsDisabledError", {}) {
  override get message(): string {
    return "Tailscale Serve needs HTTPS enabled on the tailnet. Enable HTTPS certificates at https://login.tailscale.com/admin/dns.";
  }
}

export const ensureTailscaleServe = Effect.fn("tailscale.ensureTailscaleServe")(function* (input: {
  readonly localPort: number;
  readonly servePort?: number;
  readonly localHost?: string;
}): Effect.fn.Return<
  void,
  TailscaleCommandError | TailscaleServeHttpsDisabledError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  // Without the capability `tailscale serve` prints an enablement notice and exits 0, or blocks on
  // it, having configured nothing either way.
  const status = yield* Effect.result(readFreshTailscaleStatus);
  if (Result.isFailure(status)) {
    const error = status.failure;
    if (error._tag === "TailscaleCommandSpawnError" && isMissingExecutableCause(error.cause)) {
      return yield* error;
    }
  } else if (status.success.httpsServeEnabled === false) {
    return yield* new TailscaleServeHttpsDisabledError();
  }
  const servePort = input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT;
  const localHost = input.localHost ?? "127.0.0.1";
  const args = ["serve", "--bg", `--https=${servePort}`, `http://${localHost}:${input.localPort}`];
  return yield* runTailscaleCommand(args, TAILSCALE_SERVE_TIMEOUT);
});

/** A Serve route: a web handler at `mount` on `servePort`, or a TCP forward without one. */
export interface TailscaleServeRoute {
  readonly servePort: number;
  readonly mount?: string;
  /** The machine name a web route serves under. */
  readonly host?: string;
  /** A target, such as a name, that may dial this server or another service on the same port. */
  readonly ambiguous?: string;
  /** The Tailscale Service it belongs to, or `foreground` for a `tailscale serve` still running. */
  readonly owner?: string;
}

/**
 * The `tailscale` arguments that turn `route` off; a foreground route has none, since it ends with
 * its command. A web route names its path: without one the CLI removes every handler on the port,
 * and answers its own confirmation prompt with yes when nobody is there to answer.
 */
export const tailscaleServeOffArgs = (
  route: TailscaleServeRoute,
): ReadonlyArray<string> | undefined =>
  route.owner === "foreground"
    ? undefined
    : [
        "serve",
        ...(route.owner === undefined ? [] : [`--service=${route.owner}`]),
        ...(route.mount === undefined
          ? [`--tcp=${route.servePort}`]
          : [`--https=${route.servePort}`, `--set-path=${route.mount}`]),
        "off",
      ];

/** Removes the web handler at `mount` on `servePort`, the root one `ensureTailscaleServe` adds by default. */
export const disableTailscaleServe = Effect.fn("tailscale.disableTailscaleServe")(function* (
  input: {
    readonly servePort?: number;
    readonly mount?: string;
  } = {},
): Effect.fn.Return<void, TailscaleCommandError, ChildProcessSpawner.ChildProcessSpawner> {
  return yield* runTailscaleCommand(
    tailscaleServeOffArgs({
      servePort: input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT,
      mount: input.mount ?? "/",
    })!,
    TAILSCALE_SERVE_TIMEOUT,
  );
});

/** Removes a TCP forward on `servePort`; one port holds one forward, so nothing else goes. */
export const disableTailscaleServeTcp = (servePort: number) =>
  runTailscaleCommand(tailscaleServeOffArgs({ servePort })!, TAILSCALE_SERVE_TIMEOUT);

const TailscaleServeConfigJson = Schema.Struct({
  TCP: Schema.optional(
    Schema.Record(Schema.String, Schema.Struct({ TCPForward: Schema.optional(Schema.String) })),
  ),
  Web: Schema.optional(
    Schema.Record(
      Schema.String,
      Schema.Struct({
        Handlers: Schema.optional(
          Schema.Record(Schema.String, Schema.Struct({ Proxy: Schema.optional(Schema.String) })),
        ),
      }),
    ),
  ),
});
const TailscaleServeStatusJson = Schema.Struct({
  ...TailscaleServeConfigJson.fields,
  // A Tailscale Service's routes, and those of each `tailscale serve` still running in the foreground.
  Services: Schema.optional(Schema.Record(Schema.String, TailscaleServeConfigJson)),
  Foreground: Schema.optional(Schema.Record(Schema.String, TailscaleServeConfigJson)),
});
// A node without any Serve configuration prints `null`.
const decodeTailscaleServeStatusJson = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.NullOr(TailscaleServeStatusJson)),
);

/**
 * Whether a proxy to `hostname` dials `bindHost`. `0.0.0.0` reaches 127.0.0.1. `[::]` may reach
 * either loopback, since Go dials `::` and then 0.0.0.0 (golang/go#18806), and a name such as
 * `localhost` may resolve to whatever the server binds.
 */
const reaches = (hostname: string, bindHost: string): "exact" | "either" | undefined => {
  let address = normalizeHostname(hostname);
  // Compare IPv6 by value: 0:0:0:0:0:ffff:7f00:1 is ::ffff:7f00:1.
  if (address.includes(":") && URL.canParse(`http://[${address}]`)) {
    address = normalizeHostname(new URL(`http://[${address}]`).hostname);
  }
  // An IPv4-mapped address can be written as hex, such as ::ffff:7f00:1 for 127.0.0.1.
  const mapped = /^::ffff:([\da-f]{1,4}):([\da-f]{1,4})$/u.exec(address);
  if (mapped !== null) {
    const high = Number.parseInt(mapped[1]!, 16);
    const low = Number.parseInt(mapped[2]!, 16);
    address = [high >>> 8, high & 0xff, low >>> 8, low & 0xff].join(".");
  } else if (address.startsWith("::ffff:")) {
    address = address.slice("::ffff:".length);
  }
  // Strict, as Go's ParseIP is; anything else, such as `127.1` or `box.1`, goes to the resolver.
  const literal =
    address.includes(":") ||
    /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/u.test(address);
  if (!literal) return "either";
  if (address === "::")
    return bindHost === "127.0.0.1" || bindHost === "::1" ? "either" : undefined;
  return (address === "0.0.0.0" ? "127.0.0.1" : address) === bindHost ? "exact" : undefined;
};

/** The URL Tailscale's proxy dials for a handler's `Proxy`, expanded as its `expandProxyArg` does. */
const expandProxy = (proxy: string) =>
  /^\d+$/u.test(proxy)
    ? `http://127.0.0.1:${proxy}`
    : proxy.startsWith("https+insecure://")
      ? `https://${proxy.slice("https+insecure://".length)}`
      : /^(?:https?:\/\/|unix:)/u.test(proxy)
        ? proxy
        : `http://${proxy}`;

/**
 * The host and port a proxy target dials, read as Go's url.Parse reads it rather than as a WHATWG
 * URL, which rejects `box.1` and rewrites `127.1`; none for a Unix socket.
 */
const dialedHostPort = (url: string) => {
  const match = /^(https?|tcp):\/\/(?:[^@/?#]*@)?(\[[^\]]*\]|[^/?#:]*)(?::(\d*))?/iu.exec(url);
  if (match === null) return undefined;
  const [, scheme = "", host = "", port] = match;
  return { host, port: port || (scheme.toLowerCase() === "https" ? "443" : "80") };
};

const reachesTarget = (url: string, target: { readonly host: string; readonly port: number }) => {
  const dialed = dialedHostPort(url);
  // Go reads the port as a decimal number, so 03773 is 3773.
  if (dialed === undefined || Number(dialed.port) !== target.port) return undefined;
  const reach = reaches(dialed.host, target.host);
  return reach === undefined ? undefined : { reach, hostname: dialed.host };
};

/**
 * The Serve routes that forward to the server bound at `target`, or undefined when the status
 * cannot be read.
 */
export const parseTailscaleServeRoutesTo = (
  rawServeStatusJson: string,
  target: { readonly host: string; readonly port: number },
): ReadonlyArray<TailscaleServeRoute> | undefined => {
  const status = decodeTailscaleServeStatusJson(rawServeStatusJson);
  if (Option.isNone(status)) return undefined;
  const routesIn = (
    config: typeof TailscaleServeConfigJson.Type | undefined,
    owner?: string,
  ): ReadonlyArray<TailscaleServeRoute> => {
    const scope = owner === undefined ? {} : { owner };
    const reached = (url: string) => {
      const found = reachesTarget(url, target);
      if (found === undefined) return undefined;
      return found.reach === "either" ? { ambiguous: found.hostname } : {};
    };
    const tcp = Object.entries(config?.TCP ?? {}).flatMap(([port, handler]) => {
      const reach =
        handler.TCPForward === undefined || handler.TCPForward.startsWith("unix:")
          ? undefined
          : reached(`tcp://${handler.TCPForward}`);
      return reach !== undefined && Number.isInteger(Number(port))
        ? [{ servePort: Number(port), ...reach, ...scope }]
        : [];
    });
    const web = Object.entries(config?.Web ?? {}).flatMap(([hostPort, site]) => {
      const separator = hostPort.lastIndexOf(":");
      const servePort = Number(hostPort.slice(separator + 1));
      if (!Number.isInteger(servePort)) return [];
      const host = hostPort.slice(0, separator);
      return Object.entries(site.Handlers ?? {}).flatMap(([mount, handler]) => {
        const reach = handler.Proxy === undefined ? undefined : reached(expandProxy(handler.Proxy));
        return reach === undefined ? [] : [{ servePort, mount, host, ...reach, ...scope }];
      });
    });
    return [...tcp, ...web];
  };
  return [
    ...routesIn(status.value ?? undefined),
    ...Object.entries(status.value?.Services ?? {}).flatMap(([name, service]) =>
      routesIn(service, name),
    ),
    ...Object.values(status.value?.Foreground ?? {}).flatMap((session) =>
      routesIn(session, "foreground"),
    ),
  ];
};

/** The Serve routes that forward to the server bound at `target` on this machine. */
export const readTailscaleServeRoutesTo = (target: {
  readonly host: string;
  readonly port: number;
}) =>
  readTailscaleOutput("serve", ["serve", "status", "--json"], {
    timeout: TAILSCALE_SERVE_TIMEOUT,
  }).pipe(
    Effect.flatMap(unwrapTailscaleOutput),
    Effect.flatMap((status) => {
      const routes = parseTailscaleServeRoutesTo(status, target);
      return routes === undefined
        ? Effect.fail(new TailscaleStatusParseError({ cause: "unreadable serve status" }))
        : Effect.succeed(routes);
    }),
  );

/** A handler at the root of a Serve port: this server's, or another with the loopback port it dials. */
export type TailscaleServeRootHolder =
  | { readonly ours: true }
  | { readonly ours: false; readonly loopback?: { readonly host: string; readonly port: number } };

/**
 * What answers at the root of `servePort` outside any Tailscale Service, where
 * `ensureTailscaleServe` publishes, or undefined when the status cannot be read.
 */
export const parseTailscaleServeRootHolders = (
  rawServeStatusJson: string,
  servePort: number,
  target: { readonly host: string; readonly port: number },
): ReadonlyArray<TailscaleServeRootHolder> | undefined => {
  const status = decodeTailscaleServeStatusJson(rawServeStatusJson);
  if (Option.isNone(status)) return undefined;
  const config = status.value ?? undefined;
  const tcp: ReadonlyArray<TailscaleServeRootHolder> =
    config?.TCP?.[String(servePort)]?.TCPForward === undefined ? [] : [{ ours: false }];
  const web = Object.entries(config?.Web ?? {}).flatMap(
    ([hostPort, site]): ReadonlyArray<TailscaleServeRootHolder> => {
      const root = site.Handlers?.["/"];
      if (Number(hostPort.slice(hostPort.lastIndexOf(":") + 1)) !== servePort || root === undefined)
        return [];
      if (root.Proxy === undefined) return [{ ours: false }];
      const url = expandProxy(root.Proxy);
      if (reachesTarget(url, target) !== undefined) return [{ ours: true }];
      const dialed = dialedHostPort(url);
      return [
        dialed !== undefined && isLocalLoopbackHost(dialed.host)
          ? {
              ours: false,
              loopback: { host: normalizeHostname(dialed.host), port: Number(dialed.port) },
            }
          : { ours: false },
      ];
    },
  );
  return [...tcp, ...web];
};

/**
 * Who holds the root of `servePort`: nobody, the server at `target`, only dead loopback ports (an
 * unclean exit leaves one), or another live server or app, whose route must be left alone.
 */
type TailscaleServeRootHolderStatus = "none" | "ours" | "other" | "dead";

/**
 * The holder status, or the missing-executable answer kept on the success channel so the
 * background route check does not record a failure span. The exported reader unwraps it.
 */
const readTailscaleServeRootHolderResult = Effect.fn("tailscale.readTailscaleServeRootHolder")(
  function* (
    servePort: number,
    target: { readonly host: string; readonly port: number },
    options?: TailscaleSpawnOptions,
  ): Effect.fn.Return<
    TailscaleServeRootHolderStatus | TailscaleMissingExecutableResult,
    TailscaleCommandError | TailscaleStatusParseError,
    ChildProcessSpawner.ChildProcessSpawner | NetService.NetService
  > {
    const output = yield* readTailscaleOutput("serve", ["serve", "status", "--json"], {
      ...options,
      timeout: TAILSCALE_SERVE_TIMEOUT,
    });
    if (output._tag === "missingExecutable") return output;
    const holders = parseTailscaleServeRootHolders(output.stdout, servePort, target);
    if (holders === undefined)
      return yield* new TailscaleStatusParseError({ cause: "unreadable serve status" });
    if (holders.length === 0) return "none" as const;
    if (holders.some((holder) => holder.ours)) return "ours" as const;
    const net = yield* NetService.NetService;
    const live = yield* Effect.forEach(holders, (holder) =>
      holder.ours || holder.loopback === undefined
        ? Effect.succeed(true)
        : net.hasListenerOnHost(holder.loopback.port, holder.loopback.host),
    );
    return live.includes(true) ? ("other" as const) : ("dead" as const);
  },
);

const unwrapServeRootHolderResult = (
  result: TailscaleServeRootHolderStatus | TailscaleMissingExecutableResult,
): Effect.Effect<TailscaleServeRootHolderStatus, TailscaleCommandSpawnError> =>
  typeof result === "string" ? Effect.succeed(result) : Effect.fail(result.error);

export const readTailscaleServeRootHolder = (
  servePort: number,
  target: { readonly host: string; readonly port: number },
  options?: TailscaleSpawnOptions,
) =>
  readTailscaleServeRootHolderResult(servePort, target, options).pipe(
    Effect.flatMap(unwrapServeRootHolderResult),
  );

const TAILSCALE_SERVE_REPAIR_INTERVAL = Duration.seconds(30);

/**
 * Publishes `localHost:localPort` on Tailscale Serve's HTTPS `servePort` for the lifetime of the
 * scope, leaving another live server's route alone, claiming the port once it is empty or left on
 * a dead port, and turning off only the root route we still own on release. Returns whether
 * startup published the route.
 */
export const manageTailscaleServe = Effect.fn("tailscale.manageTailscaleServe")(function* (input: {
  readonly localPort: number;
  readonly servePort: number;
  readonly localHost?: string;
}): Effect.fn.Return<
  boolean,
  never,
  ChildProcessSpawner.ChildProcessSpawner | NetService.NetService | Scope.Scope
> {
  const urlHost = input.localHost ?? "127.0.0.1";
  const localHost = urlHost.replace(/^\[|\]$/gu, "");
  const route = {
    localPort: input.localPort,
    urlHost,
    localHost,
    servePort: input.servePort,
  };
  const target = { host: route.localHost, port: route.localPort };

  const platform = yield* HostProcess.Platform;
  // A repair can publish after a failed startup. An interrupted publish may also have taken effect.
  let mayOwnRoute = false;
  const readHolder = readTailscaleServeRootHolder(route.servePort, target).pipe(
    Effect.tap((holder) =>
      Effect.sync(() => {
        if (holder !== "other") mayOwnRoute = true;
      }),
    ),
  );
  const configured = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const holder = yield* readHolder.pipe(Effect.orElseSucceed(() => "unreadable" as const));
      if (holder === "other" || holder === "unreadable") {
        yield* Effect.logWarning(
          holder === "other"
            ? "Tailscale Serve left off; its port already serves another server or app"
            : "Tailscale Serve left off; its current routes could not be read",
          { localPort: route.localPort, servePort: route.servePort },
        );
        return { route, published: false };
      }
      return yield* ensureTailscaleServe({
        localPort: route.localPort,
        servePort: route.servePort,
        localHost: route.urlHost,
      }).pipe(
        Effect.as({ route, published: true }),
        Effect.tap(() =>
          Effect.logInfo("Tailscale Serve configured", {
            localPort: route.localPort,
            servePort: route.servePort,
          }),
        ),
        Effect.catch((cause) => {
          // A route an earlier run left on this port already reaches this server. Setting it
          // again can fail, e.g. without a Tailscale operator, while the route still serves.
          if (holder === "ours") {
            return Effect.succeed({ route, published: true });
          }
          // Only an install that cannot proxy to this host fails the same way every time.
          const permanent =
            cause._tag === "TailscaleCommandExitError" &&
            cause.stderrDiagnostic === "unsupported-target";
          return Effect.logWarning(
            permanent
              ? `Tailscale Serve left off; this Tailscale install can only proxy to localhost, not ${route.urlHost}. Bind --host 127.0.0.1 or 0.0.0.0 instead`
              : "Failed to configure Tailscale Serve",
            { cause, localPort: route.localPort, servePort: route.servePort },
          ).pipe(Effect.as(permanent ? null : { route, published: false }));
        }),
      );
    }),
    (active) =>
      active && mayOwnRoute
        ? Effect.all([readTailscaleServeRoutesTo(target), readTailscaleStatus], {
            concurrency: 2,
          }).pipe(
            // Another service may hold the root route by now, or it may sit under a
            // former name, where `off` would act on the current one; only ours goes.
            Effect.map(([routes, status]) =>
              routes.some(
                (entry) =>
                  entry.servePort === active.route.servePort &&
                  entry.mount === "/" &&
                  entry.owner === undefined &&
                  entry.ambiguous === undefined &&
                  entry.host?.toLowerCase() === status.magicDnsName?.toLowerCase(),
              ),
            ),
            Effect.orElseSucceed(() => false),
            Effect.flatMap((ours) =>
              ours
                ? disableTailscaleServe({ servePort: active.route.servePort }).pipe(
                    Effect.tap(() =>
                      Effect.logInfo("Tailscale Serve disabled", {
                        servePort: active.route.servePort,
                      }),
                    ),
                  )
                : Effect.logInfo(
                    "Tailscale Serve left on; its root route is not known to be ours",
                    {
                      servePort: active.route.servePort,
                    },
                  ),
            ),
            // Bound the entire macOS cleanup, including "off". Windows needs longer to start the CLI.
            platform === "darwin"
              ? (cleanup) => cleanup.pipe(Effect.interruptible, Effect.timeout("750 millis"))
              : (cleanup) => cleanup,
            Effect.catch((cause) =>
              Effect.logWarning("Failed to disable Tailscale Serve", {
                cause,
                servePort: active.route.servePort,
              }),
            ),
          )
        : Effect.void,
  );

  if (configured === null) return false;

  // Startup can fail to publish and the route can go stale later, so whoever finds the port
  // empty or held by a dead port takes it.
  yield* Effect.sleep(TAILSCALE_SERVE_REPAIR_INTERVAL).pipe(
    Effect.andThen(readHolder),
    Effect.flatMap((holder) =>
      holder === "none" || holder === "dead"
        ? ensureTailscaleServe({
            localPort: configured.route.localPort,
            servePort: configured.route.servePort,
            localHost: configured.route.urlHost,
          }).pipe(
            Effect.andThen(
              Effect.logInfo("Tailscale Serve repaired", {
                localPort: configured.route.localPort,
                servePort: configured.route.servePort,
              }),
            ),
          )
        : Effect.void,
    ),
    Effect.ignore,
    Effect.forever,
    Effect.forkScoped,
  );
  return configured.published;
});

export const probeTailscaleHttpsEndpoint = Effect.fn("tailscale.probeTailscaleHttpsEndpoint")(
  function* (input: {
    readonly baseUrl: string;
    readonly environmentId: string;
    readonly timeout?: Duration.Input;
  }) {
    const client = yield* HttpClient.HttpClient;
    const descriptor = yield* Effect.gen(function* () {
      const url = new URL("/.well-known/t3/environment", input.baseUrl);
      const response = yield* client
        .execute(HttpClientRequest.get(url.toString()))
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk));
      // Another app or another T3 server can hold the Serve port; only our own descriptor counts.
      return yield* HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)(response);
    }).pipe(Effect.timeoutOption(input.timeout ?? TAILSCALE_PROBE_TIMEOUT));

    return Option.isSome(descriptor) && descriptor.value.environmentId === input.environmentId;
  },
  Effect.orElseSucceed(() => false),
);
