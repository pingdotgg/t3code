import { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import {
  TAILSCALE_SERVE_PROBLEM_COPY,
  type TailscaleServeProblem,
} from "@t3tools/contracts/tailscaleServe";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NetService from "@t3tools/shared/Net";
import { isLocalLoopbackHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const DEFAULT_TAILSCALE_SERVE_PORT = 443;
/**
 * Bounds `tailscale status` and `tailscale debug prefs`. Allows the 1.8-2.6 s
 * `tailscale status` has been measured at when T3 Code spawns it on Windows.
 * A CLI that never answers takes longer than this to fail, because the kill
 * that follows the timeout also takes time (`taskkill` on Windows).
 */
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

const tailscaleCommandForPlatform = (platform: NodeJS.Platform): "tailscale" | "tailscale.exe" =>
  platform === "win32" ? "tailscale.exe" : "tailscale";

const TailscaleCommandContext = {
  executable: Schema.Literals(["tailscale", "tailscale.exe"]),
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
  // Only answers that confirm no daemon; a dial can also fail for want of permission. Windows
  // reports a missing service as its pipe not being found, without the usual prefix.
  [
    /doesn't appear to be running|tailscaled\.service not running|tailscale is stopped|tailscaled: the system cannot find the file specified|failed to connect to local tailscale[\s\S]*(connection refused|no such file or directory|cannot find the file)/i,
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

export class TailscaleCommandSpawnError extends Schema.TaggedError<TailscaleCommandSpawnError>()(
  "TailscaleCommandSpawnError",
  {
    ...TailscaleCommandContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to spawn tailscale ${this.subcommand}.`;
  }
}

class TailscaleCommandOutputError extends Schema.TaggedError<TailscaleCommandOutputError>()(
  "TailscaleCommandOutputError",
  {
    ...TailscaleCommandContext,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to read output from tailscale ${this.subcommand}.`;
  }
}

export class TailscaleCommandExitError extends Schema.TaggedError<TailscaleCommandExitError>()(
  "TailscaleCommandExitError",
  {
    ...TailscaleCommandContext,
    exitCode: Schema.Number,
    stdoutLength: Schema.optional(Schema.Number),
    stderrLength: Schema.Number,
    stderrDiagnostic: Schema.optional(TailscaleStderrDiagnostic),
  },
) {
  override get message(): string {
    return `tailscale ${this.subcommand} exited with code ${this.exitCode}.`;
  }
}

export class TailscaleCommandTimeoutError extends Schema.TaggedError<TailscaleCommandTimeoutError>()(
  "TailscaleCommandTimeoutError",
  {
    ...TailscaleCommandContext,
    timeoutMs: Schema.Number,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `tailscale ${this.subcommand} timed out after ${this.timeoutMs}ms.`;
  }
}

export type TailscaleCommandError =
  | TailscaleCommandSpawnError
  | TailscaleCommandOutputError
  | TailscaleCommandExitError
  | TailscaleCommandTimeoutError;

export class TailscaleStatusParseError extends Schema.TaggedError<TailscaleStatusParseError>()(
  "TailscaleStatusParseError",
  { cause: Schema.Defect() },
) {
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
  /** Narrower than `running === false`: `tailscale serve` still works while Tailscale is starting. */
  readonly stopped: boolean;
  /** There is no login, or it ran out. */
  readonly signedOut: boolean;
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
  const parts = address.split(".");
  if (parts.length !== 4) {
    return false;
  }
  const [first, second, third, fourth] = parts.map((part) => Number.parseInt(part, 10));
  if (
    first === undefined ||
    second === undefined ||
    third === undefined ||
    fourth === undefined ||
    [first, second, third, fourth].some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return false;
  }
  return first === 100 && second >= 64 && second <= 127;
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
        stopped: parsed.BackendState === "Stopped",
        signedOut: parsed.BackendState === "NeedsLogin",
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
  timeout: Duration.Duration = TAILSCALE_STATUS_TIMEOUT,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostPlatform = yield* HostProcess.Platform;
  const executable = tailscaleCommandForPlatform(hostPlatform);
  const commandContext = {
    executable,
    subcommand,
    argumentCount: args.length,
  };
  const command = ChildProcess.make(executable, [...args], {
    forceKillAfter: TAILSCALE_KILL_GRACE,
  });
  return yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(command).pipe(
      Effect.mapError((cause) => new TailscaleCommandSpawnError({ ...commandContext, cause })),
      // Spawning can also fail as a defect rather than a typed error - a
      // non-directory entry on PATH makes node throw ENOTDIR synchronously.
      // `mapError` never sees that, so it would escape as an uncaught error.
      Effect.catchDefect((cause) =>
        Effect.fail(new TailscaleCommandSpawnError({ ...commandContext, cause })),
      ),
    );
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
    return stdout;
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

export const readTailscaleStatus = readTailscaleOutput("status", ["status", "--json"]).pipe(
  Effect.flatMap(parseTailscaleStatus),
);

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
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const hostPlatform = yield* HostProcess.Platform;
  const executable = tailscaleCommandForPlatform(hostPlatform);
  const commandContext = {
    executable,
    subcommand: "serve" as const,
    argumentCount: args.length,
  };
  const timeout = Duration.fromInputUnsafe(timeoutInput);
  return yield* Effect.gen(function* () {
    const child = yield* spawner
      .spawn(ChildProcess.make(executable, args, { forceKillAfter: TAILSCALE_KILL_GRACE }))
      .pipe(
        Effect.mapError((cause) => new TailscaleCommandSpawnError({ ...commandContext, cause })),
        Effect.catchDefect((cause) =>
          Effect.fail(new TailscaleCommandSpawnError({ ...commandContext, cause })),
        ),
      );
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

export class TailscaleServeHttpsDisabledError extends Schema.TaggedError<TailscaleServeHttpsDisabledError>()(
  "TailscaleServeHttpsDisabledError",
  {},
) {
  override get message(): string {
    return "Tailscale Serve needs HTTPS enabled on the tailnet. Enable HTTPS certificates at https://login.tailscale.com/admin/dns.";
  }
}

/** The tailnet's DNS name: a machine's MagicDNS name without the machine. */
export const tailnetOfMagicDnsName = (magicDnsName: string | null): string | null =>
  magicDnsName?.toLowerCase().split(".").slice(1).join(".") || null;

/** Where the tailnet Serve was turned on for is remembered. */
export interface TailscaleServeTailnetStore {
  readonly read: Effect.Effect<string | null, PlatformError.PlatformError>;
  readonly write: (tailnet: string) => Effect.Effect<void, PlatformError.PlatformError>;
  /** Turning Serve on again is for whichever tailnet is active then. */
  readonly forget: Effect.Effect<void, PlatformError.PlatformError>;
}

/** The desktop app and the server it starts share this file through their state directory. */
export const makeTailscaleServeTailnetStore = Effect.fn("tailscale.makeServeTailnetStore")(
  function* (stateDir: string) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const file = path.join(stateDir, "tailscale-serve-tailnet");
    return {
      read: fileSystem.readFileString(file).pipe(
        Effect.map((tailnet) => tailnet.trim() || null),
        Effect.catchIf(
          (error) => error.reason._tag === "NotFound",
          () => Effect.succeed(null),
        ),
      ),
      write: (tailnet) =>
        writeFileStringAtomically({ filePath: file, contents: `${tailnet}\n` }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        ),
      forget: fileSystem.remove(file, { force: true }),
    } satisfies TailscaleServeTailnetStore;
  },
);

export const ensureTailscaleServe = Effect.fn("tailscale.ensureTailscaleServe")(function* (input: {
  readonly localPort: number;
  readonly servePort?: number;
  readonly localHost?: string;
  /** What the caller already read. */
  readonly status?: TailscaleStatus | undefined;
}): Effect.fn.Return<
  void,
  TailscaleCommandError | TailscaleServeHttpsDisabledError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  // Without the capability `tailscale serve` prints an enablement notice and exits 0, or blocks on
  // it, having configured nothing either way.
  const status =
    input.status ?? (yield* readTailscaleStatus.pipe(Effect.orElseSucceed(() => null)));
  if (status?.httpsServeEnabled === false) {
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
    Schema.Record(
      Schema.String,
      Schema.Struct({
        HTTPS: Schema.optional(Schema.Boolean),
        TCPForward: Schema.optional(Schema.String),
      }),
    ),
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
  AllowFunnel: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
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
  readTailscaleOutput("serve", ["serve", "status", "--json"], TAILSCALE_SERVE_TIMEOUT).pipe(
    Effect.flatMap((status) => {
      const routes = parseTailscaleServeRoutesTo(status, target);
      return routes === undefined
        ? Effect.fail(new TailscaleStatusParseError({ cause: "unreadable serve status" }))
        : Effect.succeed(routes);
    }),
  );

/** A handler at the root of a Serve port: this server's, or another with the loopback port it dials. */
export type TailscaleServeRootHolder =
  | { readonly ours: true; readonly host: string }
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
      const separator = hostPort.lastIndexOf(":");
      if (Number(hostPort.slice(separator + 1)) !== servePort || root === undefined) return [];
      if (root.Proxy === undefined) return [{ ours: false }];
      const url = expandProxy(root.Proxy);
      if (reachesTarget(url, target) !== undefined) {
        return [{ ours: true, host: hostPort.slice(0, separator).toLowerCase() }];
      }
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

const readTailscaleServeRootHolders = (
  servePort: number,
  target: { readonly host: string; readonly port: number },
) =>
  readTailscaleOutput("serve", ["serve", "status", "--json"], TAILSCALE_SERVE_TIMEOUT).pipe(
    Effect.flatMap((status) => {
      const holders = parseTailscaleServeRootHolders(status, servePort, target);
      return holders === undefined
        ? Effect.fail(new TailscaleStatusParseError({ cause: "unreadable serve status" }))
        : Effect.succeed(holders);
    }),
  );

// Read on every repair round, so it leaves out the peer list, which grows with the tailnet.
const readCurrentTailscaleStatus = readTailscaleOutput("status", [
  "status",
  "--json",
  "--peers=false",
]).pipe(Effect.flatMap(parseTailscaleStatus));

/**
 * Who holds the root of `servePort`: nobody, the server at `target`, only dead routes (an unclean
 * exit leaves one on a loopback port, a machine rename one under the old name), or another live
 * server or app, whose route must be left alone.
 */
export const readTailscaleServeRootHolder = Effect.fn("tailscale.readTailscaleServeRootHolder")(
  function* (servePort: number, target: { readonly host: string; readonly port: number }) {
    const net = yield* NetService.NetService;
    const holders = yield* readTailscaleServeRootHolders(servePort, target);
    if (holders.length === 0) return "none" as const;
    const ours = holders.flatMap((holder) => (holder.ours ? [holder.host] : []));
    if (ours.length > 0) {
      const currentName = yield* readCurrentTailscaleStatus.pipe(
        Effect.map((status) => status.magicDnsName?.toLowerCase() ?? null),
        Effect.orElseSucceed(() => null),
      );
      if (currentName === null || ours.includes(currentName)) return "ours" as const;
    }
    const live = yield* Effect.forEach(holders, (holder) => {
      if (holder.ours) return Effect.succeed(false);
      return holder.loopback === undefined
        ? Effect.succeed(true)
        : net.hasListenerOnHost(holder.loopback.port, holder.loopback.host);
    });
    return live.includes(true) ? ("other" as const) : ("dead" as const);
  },
);

const allowsFunnel = (config: typeof TailscaleServeConfigJson.Type | null, servePort: number) =>
  Object.entries(config?.AllowFunnel ?? {}).some(
    ([hostPort, allowed]) => allowed && hostPort.endsWith(`:${String(servePort)}`),
  );

/**
 * Whether Serve itself answers HTTP on `servePort`, outside any Tailscale Service, and a handler can
 * be added there: `tailscale serve` ends Funnel for every path on the port it publishes to.
 */
export const readTailscaleServePortIsShareable = Effect.fn(
  "tailscale.readTailscaleServePortIsShareable",
)(function* (servePort: number) {
  const status = decodeTailscaleServeStatusJson(
    yield* readTailscaleOutput("serve", ["serve", "status", "--json"], TAILSCALE_SERVE_TIMEOUT),
  );
  if (Option.isNone(status)) {
    return yield* new TailscaleStatusParseError({ cause: "unreadable serve status" });
  }
  return (
    Object.keys(status.value?.Web ?? {}).some((hostPort) =>
      hostPort.endsWith(`:${String(servePort)}`),
    ) && !allowsFunnel(status.value, servePort)
  );
});

/**
 * Whether the root route on `servePort` still forwards to `target`. Another service may hold it by
 * now, or it may sit under a former machine name, where `off` would act on the current one.
 */
const readOwnTailscaleServeRoute = (
  servePort: number,
  target: { readonly host: string; readonly port: number },
) =>
  Effect.all(
    [
      readTailscaleOutput("serve", ["serve", "status", "--json"], TAILSCALE_SERVE_TIMEOUT),
      readCurrentTailscaleStatus,
    ],
    { concurrency: 2 },
  ).pipe(
    Effect.flatMap(([rawServeStatus, status]) => {
      const routes = parseTailscaleServeRoutesTo(rawServeStatus, target);
      if (routes === undefined) {
        return Effect.fail(new TailscaleStatusParseError({ cause: "unreadable serve status" }));
      }
      const config = Option.getOrNull(decodeTailscaleServeStatusJson(rawServeStatus));
      return Effect.succeed({
        status,
        active: tailnetOfMagicDnsName(status.magicDnsName),
        ours: routes.some(
          (entry) =>
            entry.servePort === servePort &&
            entry.mount === "/" &&
            entry.owner === undefined &&
            entry.ambiguous === undefined &&
            entry.host?.toLowerCase() === status.magicDnsName?.toLowerCase(),
        ),
        // As `ensureTailscaleServe` leaves the port: HTTPS, and not open to the internet.
        privateHttps:
          config?.TCP?.[String(servePort)]?.HTTPS === true && !allowsFunnel(config, servePort),
      });
    }),
  );

/** Turns off the root route on `servePort` if it still forwards to `target`, on `tailnet` if given. */
export const disableOwnedTailscaleServe = Effect.fn("tailscale.disableOwnedTailscaleServe")(
  function* (input: {
    readonly servePort: number;
    readonly target: { readonly host: string; readonly port: number };
    readonly tailnet?: string | null | undefined;
  }) {
    const { servePort } = input;
    const ours = yield* readOwnTailscaleServeRoute(servePort, input.target).pipe(
      Effect.map((found) => found.ours && (!input.tailnet || found.active === input.tailnet)),
      Effect.orElseSucceed(() => false),
    );
    if (!ours) {
      yield* Effect.logInfo("Tailscale Serve left on; its root route is not known to be ours", {
        servePort,
      });
      return;
    }
    yield* disableTailscaleServe({ servePort });
    yield* Effect.logInfo("Tailscale Serve disabled", { servePort });
  },
);

const TAILSCALE_SERVE_REPAIR_INTERVAL = Duration.seconds(30);

const serveProblemOf = (
  cause:
    | TailscaleCommandError
    | TailscaleServeHttpsDisabledError
    | TailscaleStatusParseError
    | PlatformError.PlatformError,
  platform: NodeJS.Platform,
): TailscaleServeProblem => {
  if (cause._tag === "TailscaleServeHttpsDisabledError") return "https-disabled";
  // Tailscale is not installed, or not on this server's PATH.
  if (cause._tag === "TailscaleCommandSpawnError") return "not-running";
  if (cause._tag !== "TailscaleCommandExitError") return "unknown";
  if (cause.stderrDiagnostic === "not-running") return "not-running";
  if (cause.stderrDiagnostic === "not-logged-in") return "signed-out";
  // Only Linux tailscaled has an operator, and only changing routes needs one.
  return cause.stderrDiagnostic === "permission-denied" &&
    cause.subcommand === "serve" &&
    platform === "linux"
    ? "operator-required"
    : "unknown";
};

/**
 * Publishes `localHost:localPort` on Tailscale Serve's HTTPS `servePort` for the lifetime of the
 * scope, leaving another live server's route alone, claiming the port once it is empty or holds
 * only dead routes, and turning off only the root route we still own on release. Returns whether
 * startup published the route.
 */
export const manageTailscaleServe = Effect.fn("tailscale.manageTailscaleServe")(function* (input: {
  readonly localPort: number;
  readonly servePort: number;
  readonly localHost?: string;
  readonly tailnetStore?: TailscaleServeTailnetStore;
  /** Hears what keeps the route off when that changes, and undefined once nothing does. */
  readonly onProblem?: (problem: TailscaleServeProblem | undefined) => Effect.Effect<void>;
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
  // Routes belong to the active Tailscale account, so after a switch the port looks empty. With
  // nothing remembered, the first tailnet seen counts, also while saving it still fails.
  let firstSeen: string | undefined;
  let tailnet: string | undefined;
  // `serve` acts on whichever account is active when it runs, so a switch can misplace a publish.
  let mayHaveStrayed = false;
  let wasPrivateHttps = false;
  let problem: TailscaleServeProblem | undefined;
  // The repair loop meets the same problem every round, so only a change is told and logged.
  const report = Effect.fnUntraced(function* (
    next: TailscaleServeProblem | undefined,
    details?: { readonly cause: unknown; readonly message: string },
  ) {
    if (next === problem) return;
    problem = next;
    if (input.onProblem !== undefined) yield* input.onProblem(next);
    if (next === undefined) return;
    const message =
      next === "unknown"
        ? details?.message
        : `Tailscale Serve left off. ${TAILSCALE_SERVE_PROBLEM_COPY[next]}`;
    if (message === undefined) return;
    yield* Effect.logWarning(message, {
      ...(details === undefined ? {} : { cause: details.cause }),
      localPort: route.localPort,
      servePort: route.servePort,
      tailnet,
    });
  });
  const readOwnRoute = readOwnTailscaleServeRoute(route.servePort, target);
  const removeStray = readOwnRoute.pipe(
    Effect.tap(({ active, ours }) =>
      ours && active !== tailnet
        ? disableTailscaleServe({ servePort: route.servePort }).pipe(
            Effect.andThen(readOwnRoute),
            Effect.tap((after) =>
              Effect.sync(() => {
                // Gone, so a route that shows up there later is someone else's choice. After another
                // switch `off` may have missed it.
                if (!after.ours && after.active === active) mayHaveStrayed = false;
              }),
            ),
          )
        : Effect.void,
    ),
  );
  const readHolder = Effect.gen(function* () {
    const status = yield* readCurrentTailscaleStatus;
    // Tailscale still lists its routes while it is stopped or signed out, but serves none.
    if (status.stopped) return "not-running" as const;
    if (status.signedOut) return "signed-out" as const;
    const active = status.running === false ? null : tailnetOfMagicDnsName(status.magicDnsName);
    if (active === null)
      return yield* new TailscaleStatusParseError({ cause: "no active tailnet" });
    firstSeen ??= active;
    if (tailnet === undefined) {
      const remembered = yield* input.tailnetStore?.read ?? Effect.succeed(null);
      if (remembered === null) yield* input.tailnetStore?.write(firstSeen) ?? Effect.void;
      tailnet = remembered ?? firstSeen;
    }
    if (tailnet !== active) {
      if (mayHaveStrayed) yield* removeStray;
      return "paused" as const;
    }
    const holder = yield* readTailscaleServeRootHolder(route.servePort, target);
    if (holder === "other") return "port-in-use" as const;
    mayOwnRoute = true;
    return holder;
  });
  const reportUnreadable = (cause: Effect.Error<typeof readHolder>) =>
    report(serveProblemOf(cause, platform), {
      cause,
      message: "Tailscale Serve left off; its current routes or tailnet could not be read",
    });
  const publish = Effect.fnUntraced(function* (done: "configured" | "repaired") {
    wasPrivateHttps = false;
    // Finding our route afterwards only proves where this publish went if it was not there before.
    const before = yield* readOwnRoute;
    wasPrivateHttps = before.privateHttps;
    const canPublish = before.status.running !== false && before.active === tailnet;
    let published = canPublish && before.ours && before.privateHttps;
    if (canPublish && !published) {
      const strayedBefore = mayHaveStrayed;
      mayHaveStrayed = true;
      yield* ensureTailscaleServe({
        localPort: route.localPort,
        servePort: route.servePort,
        localHost: route.urlHost,
        status: before.status,
      }).pipe(
        Effect.tapError((cause) =>
          Effect.sync(() => {
            // Only these prove that the command never ran; after any other it may have published.
            if (
              cause._tag === "TailscaleCommandSpawnError" ||
              cause._tag === "TailscaleServeHttpsDisabledError"
            ) {
              mayHaveStrayed = strayedBefore;
            }
          }),
        ),
      );
      published = yield* removeStray.pipe(
        Effect.map(({ active, ours, privateHttps }) => ours && privateHttps && active === tailnet),
        Effect.orElseSucceed(() => false),
      );
      if (published) mayHaveStrayed = strayedBefore;
    }
    const details = { localPort: route.localPort, servePort: route.servePort, tailnet };
    yield* published
      ? Effect.logInfo(`Tailscale Serve ${done}`, details)
      : Effect.logWarning("Tailscale Serve not confirmed on its tailnet; checking again", details);
    return published;
  });
  /** Publishes and reports how it went: whether the route is up, or null if it never can be. */
  const claim = (holder: "none" | "dead" | "ours", done: "configured" | "repaired") =>
    publish(done).pipe(
      Effect.tap((published) => report(published ? undefined : "unknown")),
      Effect.catch((cause) => {
        // A route an earlier run left on this port already reaches this server. Setting it
        // again can fail, e.g. without a Tailscale operator, while the route still serves.
        if (holder === "ours" && wasPrivateHttps) return Effect.as(report(undefined), true);
        // Only an install that cannot proxy to this host fails the same way every time.
        const permanent =
          cause._tag === "TailscaleCommandExitError" &&
          cause.stderrDiagnostic === "unsupported-target";
        return report(serveProblemOf(cause, platform), {
          cause,
          message: permanent
            ? `Tailscale Serve left off; this Tailscale install can only proxy to localhost, not ${route.urlHost}. Bind --host 127.0.0.1 or 0.0.0.0 instead`
            : "Failed to configure Tailscale Serve",
        }).pipe(Effect.as(permanent ? null : false));
      }),
    );
  const configured = yield* Effect.acquireRelease(
    Effect.gen(function* () {
      const holder = yield* readHolder.pipe(
        Effect.catch((cause) => Effect.as(reportUnreadable(cause), "unreadable" as const)),
      );
      if (holder === "none" || holder === "dead" || holder === "ours") {
        const published = yield* claim(holder, "configured");
        return published === null ? null : { route, published };
      }
      if (holder === "paused") {
        yield* Effect.logWarning("Tailscale Serve paused; it was turned on for another tailnet", {
          localPort: route.localPort,
          servePort: route.servePort,
          tailnet,
        });
      } else if (holder !== "unreadable") {
        yield* report(holder);
      }
      return { route, published: false };
    }),
    (active) =>
      active && mayOwnRoute
        ? disableOwnedTailscaleServe({
            servePort: active.route.servePort,
            target,
            tailnet: mayHaveStrayed ? null : tailnet,
          }).pipe(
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
  // empty or holding only dead routes takes it. A route found there is checked until one is right.
  let confirmed = configured.published;
  yield* Effect.sleep(TAILSCALE_SERVE_REPAIR_INTERVAL).pipe(
    Effect.andThen(readHolder),
    Effect.flatMap((holder) =>
      holder === "none" || holder === "dead" || (holder === "ours" && !confirmed)
        ? claim(holder, "repaired").pipe(
            Effect.map((published): void => {
              confirmed ||= published === true;
            }),
          )
        : report(holder === "ours" || holder === "paused" ? undefined : holder),
    ),
    // One check that fails for no known reason does not mean a working route is gone.
    Effect.catch((cause) =>
      problem === undefined && serveProblemOf(cause, platform) === "unknown"
        ? Effect.void
        : reportUnreadable(cause),
    ),
    Effect.forever,
    Effect.forkScoped,
  );
  return configured.published;
});

export type TailscaleHttpsProbeResult = "matched" | "other-https" | "unreachable";

export const probeTailscaleHttpsEndpoint = Effect.fn("tailscale.probeTailscaleHttpsEndpoint")(
  function* (input: {
    readonly baseUrl: string;
    readonly environmentId: string;
    readonly timeout?: Duration.Input;
  }): Effect.fn.Return<TailscaleHttpsProbeResult, never, HttpClient.HttpClient> {
    const client = yield* HttpClient.HttpClient;
    const url = new URL("/.well-known/t3/environment", input.baseUrl);
    let receivedResponse = false;
    // Any HTTP response over TLS proves Tailscale Serve is actively terminating HTTPS on this port.
    const matched = yield* Effect.gen(function* () {
      const response = yield* client.execute(HttpClientRequest.get(url.toString()));
      receivedResponse = true;
      // Another app or another T3 server can hold the Serve port; only our own descriptor counts.
      const ok = yield* HttpClientResponse.filterStatusOk(response);
      const descriptor = yield* HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)(
        ok,
      );
      return descriptor.environmentId === input.environmentId;
    }).pipe(
      Effect.timeoutOption(input.timeout ?? TAILSCALE_PROBE_TIMEOUT),
      Effect.map((result) => Option.isSome(result) && result.value),
      Effect.orElseSucceed(() => false),
    );
    return matched ? "matched" : receivedResponse ? "other-https" : "unreachable";
  },
);
