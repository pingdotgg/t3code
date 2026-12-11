import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
  PortSchema,
  type TailscaleServeStatus,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { acquireSelectionLock } from "@t3tools/shared/selectionLock";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import {
  formatHostForUrl,
  isLocalLoopbackHost,
  normalizeHostname,
} from "@t3tools/shared/hostClassification";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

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
  ID: Schema.optional(Schema.Unknown),
  DNSName: Schema.optional(Schema.Unknown),
  TailscaleIPs: Schema.optional(Schema.Unknown),
  CapMap: Schema.optional(Schema.Unknown),
});

const TailscaleStatusJson = Schema.Struct({
  BackendState: Schema.optional(Schema.Unknown),
  Self: Schema.optional(Schema.NullOr(TailscaleStatusSelf)),
});

export type TailscaleStatusJson = typeof TailscaleStatusJson.Type;

export interface TailscaleStatus {
  /**
   * `tailscale down` keeps `Self` from the last netmap, so the DNS name alone
   * does not mean the tailnet is reachable. `null` when the CLI omits BackendState.
   */
  readonly running: boolean | null;
  readonly needsLogin: boolean;
  readonly nodeId?: string;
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
        needsLogin: parsed.BackendState === "NeedsLogin",
        ...(typeof parsed.Self?.ID === "string" && parsed.Self.ID
          ? { nodeId: parsed.Self.ID }
          : {}),
        magicDnsName: normalizeMagicDnsName(parsed),
        tailnetIpv4Addresses,
        httpsServeEnabled:
          typeof capMap === "object" && capMap !== null && !Array.isArray(capMap)
            ? Object.hasOwn(capMap, "https")
            : null,
      };
    }),
  );

const spawnTailscale = Effect.fn("tailscale.spawn")(function* (
  context: Schema.Struct.Type<typeof TailscaleCommandContext>,
  args: readonly string[],
  allowMacApp: boolean,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const mac = (yield* HostProcess.Platform) === "darwin";
  const spawn = (command: string) =>
    spawner.spawn(
      ChildProcess.make(command, args, {
        forceKillAfter: TAILSCALE_KILL_GRACE,
        ...(mac ? { env: { TAILSCALE_BE_CLI: "1" }, extendEnv: true } : {}),
      }),
    );
  return yield* spawn(context.executable).pipe(
    // The macOS app can prompt for access. Only try its bundled CLI for Serve, never passive discovery.
    Effect.catchIf(
      (error) => mac && allowMacApp && error.reason._tag === "NotFound",
      () => spawn("/Applications/Tailscale.app/Contents/MacOS/Tailscale"),
    ),
    Effect.mapError((cause) => new TailscaleCommandSpawnError({ ...context, cause })),
    // Node can throw ENOTDIR synchronously when a PATH entry is a file.
    Effect.catchDefect((cause) =>
      Effect.fail(new TailscaleCommandSpawnError({ ...context, cause })),
    ),
  );
});

const readTailscaleOutput = Effect.fn("tailscale.readTailscaleOutput")(function* (
  subcommand: "status" | "serve" | "debug",
  args: readonly string[],
  timeout: Duration.Duration = TAILSCALE_STATUS_TIMEOUT,
  allowMacApp = subcommand === "serve",
) {
  const executable = tailscaleCommandForPlatform(yield* HostProcess.Platform);
  const commandContext = { executable, subcommand, argumentCount: args.length };
  return yield* Effect.gen(function* () {
    const child = yield* spawnTailscale(commandContext, args, allowMacApp);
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

// Serve setup and discovery start from a user action, so they may use the macOS app's CLI.
const readStatusJson = readTailscaleOutput(
  "status",
  ["status", "--json"],
  TAILSCALE_STATUS_TIMEOUT,
  true,
);
export const readTailscaleServeStatus = readStatusJson.pipe(Effect.flatMap(parseTailscaleStatus));

const PeerStatus = Schema.Struct({
  ID: Schema.String,
  DNSName: Schema.String,
  UserID: Schema.Int,
  AltSharerUserID: Schema.optional(Schema.Number),
  Online: Schema.optional(Schema.Boolean),
  Tags: Schema.optional(Schema.NullOr(Schema.Array(Schema.String))),
});
const decodePeerStatus = Schema.decodeUnknownOption(PeerStatus);
const decodePeers = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      BackendState: Schema.Literal("Running"),
      Self: PeerStatus,
      Peer: Schema.optional(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
    }),
  ),
);

const magicDnsHost = (name: string) => {
  const host = name.toLowerCase().replace(/\.$/u, "");
  return /^[a-z0-9][a-z0-9-]{0,62}\.[a-z0-9][a-z0-9-]{0,62}\.ts\.net$/u.test(host)
    ? host
    : undefined;
};

// Discovery is initiated by the desktop user. Never probe other tailnet members,
// shared machines, or arbitrary names taken from an environment descriptor.
export const parseTailscalePeers = (json: string) =>
  decodePeers(json).pipe(
    Effect.mapError((cause) => new TailscaleStatusParseError({ cause })),
    Effect.map(({ Self, Peer }) => {
      const host = magicDnsHost(Self.DNSName);
      if (!host || !Self.ID || !Self.UserID || Self.Tags?.length) return null;
      const suffix = host.slice(host.indexOf("."));
      const peers = [];
      for (const value of Object.values(Peer ?? {})) {
        const peer = Option.getOrUndefined(decodePeerStatus(value));
        if (
          !peer?.Online ||
          !peer.ID ||
          peer.ID === Self.ID ||
          peer.UserID !== Self.UserID ||
          peer.AltSharerUserID ||
          peer.Tags?.length
        )
          continue;
        const name = magicDnsHost(peer.DNSName);
        if (name && name !== host && name.endsWith(suffix)) {
          peers.push({ nodeId: peer.ID, host: name });
        }
      }
      return { self: { nodeId: Self.ID, host }, peers };
    }),
  );

export const readTailscalePeers = readStatusJson.pipe(Effect.flatMap(parseTailscalePeers));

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
  const executable = tailscaleCommandForPlatform(yield* HostProcess.Platform);
  const commandContext = { executable, subcommand: "serve" as const, argumentCount: args.length };
  const timeout = Duration.fromInputUnsafe(timeoutInput);
  return yield* Effect.gen(function* () {
    const child = yield* spawnTailscale(commandContext, args, true);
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

interface TailscaleServeTarget {
  readonly localPort: number;
  readonly servePort?: number;
  readonly localHost?: string;
}

function publishTailscaleServe(input: TailscaleServeTarget) {
  const servePort = input.servePort ?? DEFAULT_TAILSCALE_SERVE_PORT;
  const localHost = input.localHost ?? "127.0.0.1";
  const args = ["serve", "--bg", `--https=${servePort}`, `http://${localHost}:${input.localPort}`];
  return runTailscaleCommand(args, TAILSCALE_SERVE_TIMEOUT);
}

export const ensureTailscaleServe = Effect.fn("tailscale.ensureTailscaleServe")(function* (
  input: TailscaleServeTarget,
): Effect.fn.Return<
  void,
  TailscaleCommandError | TailscaleServeHttpsDisabledError,
  ChildProcessSpawner.ChildProcessSpawner
> {
  // Without the capability `tailscale serve` prints an enablement notice and exits 0, or blocks on
  // it, having configured nothing either way.
  const status = yield* Effect.option(readTailscaleServeStatus);
  if (Option.isSome(status) && status.value.httpsServeEnabled === false) {
    return yield* new TailscaleServeHttpsDisabledError();
  }
  return yield* publishTailscaleServe(input);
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
  AllowFunnel: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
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
  readTailscaleOutput("serve", ["serve", "status", "--json"], TAILSCALE_SERVE_TIMEOUT).pipe(
    Effect.flatMap((status) => {
      const routes = parseTailscaleServeRoutesTo(status, target);
      return routes === undefined
        ? Effect.fail(new TailscaleStatusParseError({ cause: "unreadable serve status" }))
        : Effect.succeed(routes);
    }),
  );

export const ServeMapping = Schema.Struct({
  nodeId: Schema.optionalKey(Schema.String),
  magicDnsName: Schema.String,
  servePort: PortSchema,
  host: Schema.String,
  port: PortSchema,
});
export type ServeMapping = typeof ServeMapping.Type;
const sameMapping = Schema.toEquivalence(ServeMapping);

type ServeTarget = Pick<ServeMapping, "host" | "port">;
type TailscaleServeRootHolder =
  | { readonly ours: true }
  | { readonly ours: false; readonly loopback?: ServeTarget };

const proxyMatches = (proxy: string | undefined, target: ServeTarget) =>
  proxy !== undefined &&
  expandProxy(proxy).replace(/\/$/u, "") ===
    `http://${formatHostForUrl(target.host)}:${target.port}`;

function rootHolders(
  config: typeof TailscaleServeStatusJson.Type | null,
  servePort: number,
  target: ServeTarget,
  magicDnsName?: string,
): ReadonlyArray<TailscaleServeRootHolder> {
  const matches = (hostPort: string) =>
    magicDnsName === undefined
      ? Number(hostPort.slice(hostPort.lastIndexOf(":") + 1)) === servePort
      : hostPort.toLowerCase() === `${magicDnsName.toLowerCase()}:${servePort}`;
  if (
    config?.TCP?.[String(servePort)]?.TCPForward !== undefined ||
    Object.entries(config?.AllowFunnel ?? {}).some(([key, enabled]) => enabled && matches(key)) ||
    Object.values(config?.Foreground ?? {}).some(
      (session) => session.TCP?.[String(servePort)] || Object.keys(session.Web ?? {}).some(matches),
    )
  )
    return [{ ours: false }];
  return Object.entries(config?.Web ?? {}).flatMap(
    ([hostPort, site]): ReadonlyArray<TailscaleServeRootHolder> => {
      if (!matches(hostPort)) return [];
      // A second handler can intercept /oauth/token or serve script on the same origin.
      const handlers = site.Handlers ?? {};
      if (Object.keys(handlers).some((mount) => mount !== "/")) return [{ ours: false }];
      const root = handlers["/"];
      if (root === undefined) return [];
      if (proxyMatches(root.Proxy, target)) return [{ ours: true }];
      if (root.Proxy === undefined) return [{ ours: false }];
      const dialed = dialedHostPort(expandProxy(root.Proxy));
      // Never reclaim a name, a different protocol, or a path on a shared proxy.
      if (
        dialed &&
        normalizeHostname(dialed.host) !== "localhost" &&
        isLocalLoopbackHost(dialed.host)
      ) {
        const loopback = { host: normalizeHostname(dialed.host), port: Number(dialed.port) };
        if (proxyMatches(root.Proxy, loopback)) return [{ ours: false, loopback }];
      }
      return [{ ours: false }];
    },
  );
}

/** @public */
export function parseTailscaleServeRootHolders(
  raw: string,
  servePort: number,
  target: ServeTarget,
  magicDnsName?: string,
) {
  const config = decodeTailscaleServeStatusJson(raw);
  return Option.isNone(config)
    ? undefined
    : rootHolders(config.value, servePort, target, magicDnsName);
}

const readServeConfig = readTailscaleOutput(
  "serve",
  ["serve", "status", "--json"],
  TAILSCALE_SERVE_TIMEOUT,
).pipe(
  Effect.flatMap((raw) => {
    const status = decodeTailscaleServeStatusJson(raw);
    return Effect.fromOption(status).pipe(
      Effect.mapError(() => new TailscaleStatusParseError({ cause: "unreadable serve status" })),
    );
  }),
);

/** Only a single, unambiguous HTTP root may receive pairing credentials. */
export const servesTailscaleTarget = Effect.fn("tailscale.servesTarget")(function* (
  route: ServeMapping,
) {
  const holders = rootHolders(yield* readServeConfig, route.servePort, route, route.magicDnsName);
  return holders.length === 1 && holders[0]?.ours === true;
});

export const readTailscaleServeRootHolder = Effect.fn("tailscale.readTailscaleServeRootHolder")(
  function* (mapping: ServeMapping, owner?: TailscaleServeOwner) {
    const holders = rootHolders(
      yield* readServeConfig,
      mapping.servePort,
      mapping,
      mapping.magicDnsName,
    );
    if (holders.length === 0) return "none" as const;
    if (holders.length !== 1) return "other" as const;
    const holder = holders[0]!;
    if (holder.ours) return "ours" as const;
    // A stopped app still owns its route. Reclaim only a recorded proxy from this T3 home.
    if (!owner || !holder.loopback) return "other" as const;
    const previous = { ...mapping, ...holder.loopback };
    const saved = yield* owner.read.pipe(Effect.orElseSucceed(() => []));
    if (!saved.some((route) => sameMapping(route, previous))) return "other" as const;
    const net = yield* NetService.NetService;
    return (yield* net.hasListenerOnHost(previous.port, previous.host))
      ? ("other" as const)
      : ("stale" as const);
  },
);

export class TailscaleServeCleanupError extends Schema.TaggedError<TailscaleServeCleanupError>()(
  "TailscaleServeCleanupError",
  {
    servePort: Schema.Number,
    magicDnsName: Schema.optional(Schema.String),
    reason: Schema.optional(
      Schema.Literals(["unavailable", "renamed", "profile", "reserved", "busy"]),
    ),
    filePath: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    const origin = this.magicDnsName
      ? `${this.magicDnsName}:${this.servePort}`
      : `port ${this.servePort}`;
    if (this.reason === "busy") {
      return `Could not lock the Tailscale Serve settings for ${origin}. Retry after the other operation finishes.`;
    }
    if (this.reason === "reserved") {
      return `Another T3 Code backend uses this local port for ${origin}. Turn off Tailscale HTTPS there or choose a different local port.`;
    }
    if (this.reason === "profile") {
      return `Cannot check the T3 Code route on ${origin} with the current Tailscale profile. Switch to the profile that owns this address, then retry.`;
    }
    if (this.reason === "renamed") {
      return `T3 Code still has a Serve route on ${origin}, a former name of this machine. Check \`tailscale serve status --json\`. Restore the old name to turn off that root, then retry.`;
    }
    if (this.reason === "unavailable") {
      return `Cannot verify removal of the T3 Code route on ${origin}. Start Tailscale, sign in and make sure its CLI is available, then retry.${this.filePath ? ` The route is recorded in ${this.filePath}.` : ""}`;
    }
    return `Could not verify removal of the T3 Code route on ${origin}. Check \`tailscale serve status\`. If the root still points to T3 Code, run \`tailscale serve --https=${this.servePort} --set-path=/ off\`, then retry.`;
  }
}

const hasOwnedRoot = (config: typeof TailscaleServeStatusJson.Type | null, route: ServeMapping) =>
  Object.entries(config?.Web ?? {}).some(
    ([key, site]) =>
      key.toLowerCase() === `${route.magicDnsName.toLowerCase()}:${route.servePort}` &&
      proxyMatches(site.Handlers?.["/"]?.Proxy, route),
  );

const releaseMapping = Effect.fn("tailscale.releaseMapping")(function* (
  route: ServeMapping,
  filePath?: string,
) {
  const { servePort, magicDnsName } = route;
  const error = (reason?: TailscaleServeCleanupError["reason"], cause?: unknown) =>
    new TailscaleServeCleanupError({ servePort, magicDnsName, filePath, reason, cause });
  // Serve config is per profile. An empty config on another profile proves nothing.
  const check = Effect.gen(function* () {
    const owned = hasOwnedRoot(yield* readServeConfig, route);
    const node = yield* readTailscaleServeStatus;
    if (node.running === false || node.needsLogin || !node.magicDnsName)
      return yield* error("unavailable");
    if (route.nodeId && route.nodeId !== node.nodeId) return yield* error("profile");
    // The CLI's off command always acts on the machine's current name.
    if (node.magicDnsName.toLowerCase() !== magicDnsName.toLowerCase()) {
      if (owned) return yield* error("renamed");
      if (!route.nodeId) return yield* error("profile");
    }
    return owned;
  });
  const remove = Effect.gen(function* () {
    if (!(yield* check)) return;
    yield* disableTailscaleServe({ servePort }).pipe(Effect.ignore);
    if (yield* check) return yield* error();
  });
  yield* remove.pipe(
    Effect.mapError((cause) => {
      if (cause._tag === "TailscaleServeCleanupError") return cause;
      const status = tailscaleServeFailure(cause);
      return error(
        status === "cli-unavailable" || status === "not-running" || status === "not-logged-in"
          ? "unavailable"
          : undefined,
        cause,
      );
    }),
  );
});

const mappingsJson = Schema.fromJsonString(Schema.ArrayEnsure(ServeMapping));
const readMappings = (fs: FileSystem.FileSystem, filePath: string) =>
  fs.readFileString(filePath).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(mappingsJson)),
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed([]),
    ),
  );

// A WSL-only desktop and a native Windows server can run in the same Windows home.
const ownerFiles = { server: "tailscale-serve.json", wsl: "tailscale-serve-wsl.json" };

/** A stopped daemon can restore an old proxy when it comes back. Avoid its target during automatic port selection. */
export const recordedServePorts = Effect.fn("tailscale.recordedServePorts")(function* (
  stateDir: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const ports = new Set<number>();
  for (const file of Object.values(ownerFiles)) {
    const routes = yield* readMappings(fs, path.join(stateDir, file));
    for (const route of routes) ports.add(route.port);
  }
  return ports;
});

/** A renamed node can keep both roots. Never forget one before verifying its removal. */
export const makeTailscaleServeOwner = Effect.fn("tailscale.makeServeOwner")(function* (
  stateDir: string,
  owner: keyof typeof ownerFiles = "server",
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const filePath = path.join(stateDir, ownerFiles[owner]);
  const read = readMappings(fs, filePath);
  // A controller can turn Serve off while the backend repairs it. Serialize the daemon
  // change together with the file update, so an interrupted restart can always recover.
  const withLock = <A, E, R>(servePort: number, operation: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => acquireSelectionLock(path.join(stateDir, ownerFiles.server)),
        catch: (cause) => new TailscaleServeCleanupError({ servePort, reason: "busy", cause }),
      }),
      () => operation,
      (releaseLock) => Effect.sync(releaseLock).pipe(Effect.ignoreCause({ log: true })),
    );
  const save = Effect.fn("tailscale.saveServeOwners")(function* (
    routes: ReadonlyArray<ServeMapping>,
  ) {
    if (routes.length === 0) return yield* fs.remove(filePath, { force: true });
    const contents = yield* Schema.encodeEffect(mappingsJson)(routes);
    yield* writeFileStringAtomically({ filePath, contents }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });
  const record = Effect.fn("tailscale.recordServeOwner")(function* (route: ServeMapping) {
    const saved = yield* read;
    if (saved.some((item) => sameMapping(item, route))) return;
    yield* save([...saved, route]);
  });
  const release = Effect.fn("tailscale.releaseServeOwner")(
    function* (port: number, intent?: "disable") {
      const saved = yield* read;
      const remaining: ServeMapping[] = [];
      const pending: ServeMapping[] = [];
      let failure: TailscaleServeCleanupError | undefined;
      for (const route of saved) {
        if (route.servePort === port) {
          const result = yield* Effect.result(
            releaseMapping(route, filePath).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            ),
          );
          if (result._tag === "Success") continue;
          if (intent === "disable" && result.failure.reason === "profile" && route.nodeId) {
            pending.push(route);
          } else if (!failure || failure.reason === "profile") {
            failure = result.failure;
          }
        }
        remaining.push(route);
      }
      if (remaining.length !== saved.length) yield* save(remaining);
      if (failure) return yield* failure;
      if (pending.length === 0) return [];

      // A removed account may never return. Stop repair on this profile only after checking
      // that its root is clean, even if the new node inherited the previous node's name.
      const { node, config } = yield* Effect.all({
        node: readTailscaleServeStatus,
        config: readServeConfig,
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      const { magicDnsName } = node;
      if (!node.nodeId || !magicDnsName || node.running === false || node.needsLogin) {
        return yield* new TailscaleServeCleanupError({
          servePort: port,
          reason: "unavailable",
          filePath,
        });
      }
      if (
        pending.some(
          (route) =>
            route.nodeId === node.nodeId || hasOwnedRoot(config, { ...route, magicDnsName }),
        )
      ) {
        return yield* new TailscaleServeCleanupError({
          servePort: port,
          magicDnsName,
          reason: "profile",
        });
      }
      return pending.map((route) => `${route.magicDnsName}:${port}`);
    },
    (effect, port, _intent?: "disable") =>
      withLock(port, effect).pipe(
        Effect.mapError((cause) =>
          cause._tag === "TailscaleServeCleanupError"
            ? cause
            : new TailscaleServeCleanupError({ servePort: port, cause }),
        ),
      ),
  );
  // An interrupted stop must not expose a replacement server through a previous proxy.
  const prepareForBind = Effect.fn("tailscale.prepareForBind")(function* (
    targetPorts: ReadonlyArray<number>,
    servePort: number | undefined,
  ) {
    if ((yield* HostProcess.Platform) === "win32" && targetPorts.length > 0) {
      const other = owner === "wsl" ? ownerFiles.server : ownerFiles.wsl;
      const reserved = (yield* readMappings(fs, path.join(stateDir, other))).find((route) =>
        targetPorts.includes(route.port),
      );
      if (reserved) {
        return yield* new TailscaleServeCleanupError({
          reason: "reserved",
          servePort: reserved.servePort,
          magicDnsName: reserved.magicDnsName,
        });
      }
    }
    const previous = yield* read;
    for (const port of new Set(previous.map((route) => route.servePort))) {
      if (port === servePort) continue;
      const reusesTarget = previous.some(
        (route) => route.servePort === port && targetPorts.includes(route.port),
      );
      yield* release(port).pipe(
        Effect.catch((error) =>
          reusesTarget ? Effect.fail(error) : Effect.logWarning(error.message),
        ),
      );
    }
  });
  return { read, record, release, prepareForBind, withLock };
});
export type TailscaleServeOwner = Effect.Success<ReturnType<typeof makeTailscaleServeOwner>>;

const TAILSCALE_SERVE_REPAIR_INTERVAL = Duration.seconds(30);

export function tailscaleServeFailure(
  error: TailscaleCommandError | TailscaleStatusParseError | TailscaleServeHttpsDisabledError,
): Exclude<TailscaleServeStatus, "configured" | "starting"> {
  switch (error._tag) {
    case "TailscaleCommandSpawnError":
      return "cli-unavailable";
    case "TailscaleServeHttpsDisabledError":
      return "https-disabled";
    case "TailscaleCommandExitError":
      switch (error.stderrDiagnostic) {
        case "not-logged-in":
        case "not-running":
        case "permission-denied":
        case "unsupported-target":
          return error.stderrDiagnostic;
      }
  }
  return "failed";
}

export function tailscaleServePrerequisite(node: TailscaleStatus) {
  if (node.needsLogin) return "not-logged-in" as const;
  if (node.running === false) return "not-running" as const;
  if (!node.magicDnsName) return "no-dns" as const;
  if (node.httpsServeEnabled === false) return "https-disabled" as const;
  return { magicDnsName: node.magicDnsName, ...(node.nodeId ? { nodeId: node.nodeId } : {}) };
}

/** Claim an empty port or repair our own proxy. Release only a root we published. */
export const manageTailscaleServe = Effect.fn("tailscale.manageTailscaleServe")(function* <
  R = never,
>(input: {
  readonly localPort: number;
  readonly servePort: number;
  readonly localHost?: string;
  readonly owner?: TailscaleServeOwner;
  readonly onCheck?: (
    status: TailscaleServeStatus,
    mapping: ServeMapping | undefined,
  ) => Effect.Effect<void, never, R>;
}) {
  const localHost = input.localHost ?? "127.0.0.1";
  const { localPort, servePort } = input;
  const target = { host: localHost.replace(/^\[|\]$/gu, ""), port: localPort };
  let last: TailscaleServeStatus | undefined;
  let acquired: ServeMapping | undefined;
  const releaseAcquired = Effect.suspend(() => {
    if (!acquired) return Effect.void;
    return (input.owner ? input.owner.release(servePort) : releaseMapping(acquired)).pipe(
      Effect.map(() => {
        acquired = undefined;
      }),
      Effect.catch((error) => Effect.logWarning(error.message)),
    );
  });
  const configure = Effect.gen(function* () {
    const node = tailscaleServePrerequisite(yield* readTailscaleServeStatus);
    if (typeof node === "string") return node;
    const mapping = { ...target, ...node, servePort };
    if (acquired && sameMapping(acquired, mapping) && (yield* servesTailscaleTarget(mapping))) {
      return "configured" as const;
    }
    const publish = Effect.gen(function* () {
      const holder = yield* readTailscaleServeRootHolder(mapping, input.owner);
      if (holder === "other") return "port-in-use" as const;
      // --bg can install a persistent route and then time out. Record a new target first.
      // An existing matching proxy remains its owner's until publication succeeds.
      const claim = Effect.gen(function* () {
        if (input.owner) yield* input.owner.record(mapping);
        acquired = mapping;
      });
      if (holder !== "ours" && (yield* Effect.result(claim))._tag === "Failure")
        return "failed" as const;
      yield* publishTailscaleServe({ localPort, servePort, localHost });
      if (holder === "ours" && (yield* Effect.result(claim))._tag === "Failure")
        return "failed" as const;
      if (!(yield* servesTailscaleTarget(mapping))) return "port-in-use" as const;
      yield* Effect.logInfo(
        last === undefined ? "Tailscale Serve configured" : "Tailscale Serve repaired",
        { localPort, servePort },
      );
      return "configured" as const;
    });
    return yield* (input.owner ? input.owner.withLock(servePort, publish) : publish).pipe(
      // Release takes the same lock. Roll back a new claim only after publish lets go.
      Effect.tapError(() => (acquired === mapping ? releaseAcquired : Effect.void)),
    );
  }).pipe(
    Effect.catch((error) =>
      Effect.succeed(
        error._tag === "TailscaleServeCleanupError"
          ? ("failed" as const)
          : tailscaleServeFailure(error),
      ),
    ),
    Effect.tap((status) =>
      Effect.gen(function* () {
        const changed = last !== status;
        last = status;
        if (status !== "configured") {
          if (!changed) return;
          yield* Effect.logWarning("Could not configure Tailscale Serve", {
            status,
            localPort,
            servePort,
          });
        }
        yield* (
          input.onCheck?.(status, status === "configured" ? acquired : undefined) ?? Effect.void
        );
      }),
    ),
  );
  const first = yield* Effect.acquireRelease(configure, () => releaseAcquired);
  if (first !== "unsupported-target") {
    yield* Effect.sleep(TAILSCALE_SERVE_REPAIR_INTERVAL).pipe(
      Effect.andThen(configure),
      Effect.forever,
      Effect.forkScoped,
    );
  }
  return first;
});

// Discovery can reach an unrelated HTTPS service. Bound the stream before
// decoding it, including responses without a Content-Length header.
const decodeDescriptor = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ExecutionEnvironmentDescriptor),
);
const readDescriptor = (response: HttpClientResponse.HttpClientResponse) => {
  let remaining = 64 * 1024;
  return response.stream.pipe(
    Stream.mapEffect((chunk) => {
      remaining -= chunk.byteLength;
      return remaining < 0 ? Effect.fail("oversized descriptor") : Effect.succeed(chunk);
    }),
    Stream.decodeText(),
    Stream.runFold(
      () => "",
      (text, chunk) => text + chunk,
    ),
    Effect.flatMap(decodeDescriptor),
  );
};

/** A gateway error can mean a stale proxy. Only a valid descriptor identifies the server. */
export const probeEnvironmentDescriptor = Effect.fn("tailscale.probeEnvironmentDescriptor")(
  function* (baseUrl: string, timeout: Duration.Input = TAILSCALE_PROBE_TIMEOUT) {
    const client = yield* HttpClient.HttpClient;
    const url = new URL("/.well-known/t3/environment", baseUrl);
    const request = Effect.gen(function* () {
      const response = yield* client.execute(HttpClientRequest.get(url.toString()));
      if (response.status === 502 || response.status === 503 || response.status === 504) {
        return { _tag: "unreachable" } as const;
      }
      return yield* HttpClientResponse.filterStatusOk(response).pipe(
        Effect.flatMap(readDescriptor),
        Effect.match({
          onFailure: () => ({ _tag: "not-a-t3-server" }) as const,
          onSuccess: (descriptor) => ({ _tag: "descriptor", descriptor }) as const,
        }),
      );
    });
    return yield* request.pipe(
      Effect.timeout(timeout),
      Effect.orElseSucceed(() => ({ _tag: "unreachable" }) as const),
    );
  },
);

export const probeTailscaleHttpsEndpoint = Effect.fn("tailscale.probeTailscaleHttpsEndpoint")(
  function* (input: {
    readonly baseUrl: string;
    readonly environmentId: string;
    readonly timeout?: Duration.Input;
  }) {
    const result = yield* probeEnvironmentDescriptor(input.baseUrl, input.timeout);
    return (
      result._tag === "descriptor" &&
      result.descriptor.environmentId === input.environmentId &&
      (result.descriptor.orchestrationProtocolVersion ?? 1) === ORCHESTRATION_PROTOCOL_VERSION
    );
  },
);
