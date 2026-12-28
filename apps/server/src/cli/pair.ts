import { type AuthEnvironmentScope, AuthStandardClientScopes } from "@t3tools/contracts/auth";
import {
  ExecutionEnvironmentDescriptor,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import { resolveWorktreeT3Home } from "@t3tools/shared/devHome";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { formatHostForUrl, isWildcardHost } from "@t3tools/shared/hostClassification";
import { DEFAULT_SIGNAL_EXPORT } from "@t3tools/shared/observability";
import { buildPairingAppLink } from "@t3tools/shared/remote";
import * as OtelEnvironment from "@t3tools/shared/otelEnvironment";
import {
  buildTailscaleHttpsBaseUrl,
  DEFAULT_TAILSCALE_SERVE_PORT,
  ensureTailscaleServe,
  isTailscaleOffError,
  readTailscaleServeRootHolder,
  readTailscaleServePortIsShareable,
  readTailscaleStatus,
  readTailscaleStatusJson,
} from "@t3tools/tailscale";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Schedule from "effect/Schedule";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import { pairingOwner } from "../auth/tailscalePairing.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TailscalePairing from "../persistence/TailscalePairing.ts";
import * as ServerConfig from "../config.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { resolveBaseDir } from "../os-jank.ts";
import {
  type PersistedServerRuntimeState,
  isProcessAlive,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import {
  buildPairingUrl,
  isLoopbackHost,
  renderTerminalQrCode,
  resolveHeadlessConnectionString,
} from "../startupAccess.ts";
import { authScopesFlag } from "./authScopes.ts";
import { pairRouteFlags } from "./pairRouteFlags.ts";
import { announcePairing } from "./pairDiscovery.ts";
import { baseDirFlag, TtlFromString } from "./config.ts";
import { hostShellWord, resolveHostCliCommand, resolveHostCliHint } from "./invocation.ts";

const WELL_KNOWN_ENVIRONMENT_PATH = "/.well-known/t3/environment";
const PAIR_PROBE_TIMEOUT = Duration.millis(2_500);
// Tailscale's first HTTPS request may take seconds to provision a certificate.
const TAILSCALE_PROBE_ATTEMPTS = 12;
const TAILSCALE_CERTIFICATE_TIMEOUT = Duration.seconds(60);
const TAILSCALE_PROBE_RETRY_DELAY = Duration.seconds(1);

export type PairStateVariant = "userdata" | "dev";

// Only devUrl's presence selects dev state; its value is unused.
const DEV_VARIANT_PLACEHOLDER_URL = new URL("http://localhost");

export class NoRunningServerError extends Schema.TaggedError<NoRunningServerError>()(
  "NoRunningServerError",
  {
    checkedStatePaths: Schema.Array(Schema.String),
    inLinkedWorktree: Schema.Boolean,
    serveCommand: Schema.String,
    connectCommand: Schema.String,
  },
) {
  override get message(): string {
    return [
      "No running T3 Code server found.",
      ...this.checkedStatePaths.map((statePath) => `  checked ${statePath}`),
      ...(this.inLinkedWorktree
        ? ["In a linked worktree, pass --base-dir to pair with a server outside it."]
        : []),
      `Start one with \`${this.serveCommand}\`, or connect this machine with T3 Connect: \`${this.connectCommand}\`.`,
    ].join("\n");
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class IncompatibleServerProtocolError extends Schema.TaggedError<IncompatibleServerProtocolError>()(
  "IncompatibleServerProtocolError",
  {
    serverVersion: Schema.String,
    serverProtocolVersion: Schema.Number,
    pairCommand: Schema.String,
  },
) {
  override get message(): string {
    return [
      `The running T3 Code server (${this.serverVersion}) speaks orchestration protocol ${String(this.serverProtocolVersion)}, but this CLI speaks protocol ${String(ORCHESTRATION_PROTOCOL_VERSION)}.`,
      `Pair with the matching CLI instead: \`${this.pairCommand}\`.`,
    ].join("\n");
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleUnavailableError extends Schema.TaggedError<TailscaleUnavailableError>()(
  "TailscaleUnavailableError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not talk to Tailscale. Is tailscaled running? Try `tailscale status`.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

class TailscaleOffError extends Schema.TaggedError<TailscaleOffError>()("TailscaleOffError", {}) {
  override get message(): string {
    return "Tailscale is off or disconnected. Open Tailscale on this computer, sign in if needed, and connect to your tailnet.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleStoppedError extends Schema.TaggedError<TailscaleStoppedError>()(
  "TailscaleStoppedError",
  {},
) {
  override get message(): string {
    return "Tailscale is off or stopped. Run `tailscale up`, then run this command again.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class MagicDnsNameMissingError extends Schema.TaggedError<MagicDnsNameMissingError>()(
  "MagicDnsNameMissingError",
  {},
) {
  override get message(): string {
    return "This machine has no MagicDNS name. Enable MagicDNS for your tailnet and check `tailscale status`.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleServeNotEnabledError extends Schema.TaggedError<TailscaleServeNotEnabledError>()(
  "TailscaleServeNotEnabledError",
  {},
) {
  override get message(): string {
    return "Tailscale Serve is not enabled on your tailnet. Enable HTTPS certificates at https://login.tailscale.com/admin/dns, then run this command again.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ServesOtherEnvironmentError extends Schema.TaggedError<ServesOtherEnvironmentError>()(
  "ServesOtherEnvironmentError",
  { servePort: Schema.Number },
) {
  override get message(): string {
    return `Tailscale Serve on HTTPS port ${String(this.servePort)} already fronts a different T3 Code server. Pass --tailscale-serve-port to publish this one on another port.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleServeFailedError extends Schema.TaggedError<TailscaleServeFailedError>()(
  "TailscaleServeFailedError",
  { servePort: Schema.Number, cause: Schema.Defect() },
) {
  override get message(): string {
    return `tailscale serve failed for HTTPS port ${String(this.servePort)}. Run \`tailscale serve --https=${String(this.servePort)} --bg <local-url>\` by hand to see why.`;
  }
}

export class TailscaleOperatorRequiredError extends Schema.TaggedError<TailscaleOperatorRequiredError>()(
  "TailscaleOperatorRequiredError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Tailscale refused the Serve config because this user is not its operator. Run `sudo tailscale set --operator=$USER` once, then run this command again.";
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class TailscaleServeTargetRefusedError extends Schema.TaggedError<TailscaleServeTargetRefusedError>()(
  "TailscaleServeTargetRefusedError",
  { localHost: Schema.String },
) {
  override get message(): string {
    return `This Tailscale install can only proxy to localhost, and the server listens on ${this.localHost}. Restart it with \`--host 127.0.0.1\` or \`--host 0.0.0.0\`, then run this command again.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

export class ServePortOccupiedError extends Schema.TaggedError<ServePortOccupiedError>()(
  "ServePortOccupiedError",
  { servePort: Schema.Number },
) {
  override get message(): string {
    return `HTTPS port ${String(this.servePort)} on the tailnet already serves something that is not a T3 Code server. Pass --tailscale-serve-port to publish this one on another port.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

const resolveDirectPairingBaseUrl = (
  state: PersistedServerRuntimeState,
  platform: NodeJS.Platform,
): string =>
  state.devUrl ??
  resolveHeadlessConnectionString(state.host, state.port, {
    privateNetworkOnly: state.privateNetworkOnly,
    platform,
  });

export class DevServerNotProxiableError extends Schema.TaggedError<DevServerNotProxiableError>()(
  "DevServerNotProxiableError",
  { devUrl: Schema.String },
) {
  override get message(): string {
    return `Tailscale Serve can only proxy plain-HTTP local targets, and this dev server runs at ${this.devUrl}. Pair without --tailscale instead.`;
  }

  override get [CliError.userMessage]() {
    return this.message;
  }
}

const isDevServerNotProxiableError = Schema.is(DevServerNotProxiableError);

/** Publish the single-origin web dev port, which proxies the backend. Serve requires HTTP targets. */
const resolveTailscaleLocalTarget = (
  state: PersistedServerRuntimeState,
): { readonly localPort: number; readonly localHost?: string } | DevServerNotProxiableError => {
  if (state.devUrl !== undefined) {
    const devUrl = new URL(state.devUrl);
    if (devUrl.protocol !== "http:") {
      return new DevServerNotProxiableError({ devUrl: state.devUrl });
    }
    const localPort = devUrl.port.length > 0 ? Number.parseInt(devUrl.port, 10) : 80;
    return devUrl.hostname !== "[::1]" && isLoopbackHost(devUrl.hostname)
      ? { localPort }
      : { localPort, localHost: devUrl.hostname };
  }
  if (state.host !== undefined && !isWildcardHost(state.host)) {
    return { localPort: state.port, localHost: formatHostForUrl(state.host) };
  }
  return { localPort: state.port };
};

const formatPairOutput = (input: {
  readonly serverLabel: string;
  readonly origin: string;
  readonly pairingUrl: string;
  readonly token: string;
  readonly devices: number;
  readonly expiresAt: DateTime.Utc;
  readonly notes: ReadonlyArray<string>;
}): string =>
  [
    `Pairing with ${input.serverLabel} (${input.origin}).`,
    "",
    renderTerminalQrCode(input.pairingUrl),
    "",
    `Pairing URL: ${input.pairingUrl}`,
    `App link: ${buildPairingAppLink(input.pairingUrl)}`,
    `Token: ${input.token}`,
    `Expires: ${DateTime.formatIso(input.expiresAt)}`,
    ...(input.devices > 1
      ? [`Pairings allowed: ${input.devices}. Each exchange uses one slot.`]
      : []),
    ...input.notes.flatMap((note) => ["", `Note: ${note}`]),
    "",
  ].join("\n");

type EnvironmentProbeResult =
  | { readonly _tag: "descriptor"; readonly descriptor: ExecutionEnvironmentDescriptor }
  | { readonly _tag: "unreachable" }
  | { readonly _tag: "path-not-mounted" }
  | { readonly _tag: "not-a-t3-server" };

// Tailscale Serve's reply for a path without a handler. It is Go's stock one, so other servers send it too.
const GO_NOT_FOUND_BODY = "404 page not found\n";

const probeEnvironmentDescriptor: (
  baseUrl: string,
  timeout?: Duration.Duration,
) => Effect.Effect<EnvironmentProbeResult, never, HttpClient.HttpClient> = Effect.fn(
  "pair.probeEnvironmentDescriptor",
)(
  function* (baseUrl: string, timeout = PAIR_PROBE_TIMEOUT) {
    const client = yield* HttpClient.HttpClient;
    const request = HttpClientRequest.get(new URL(WELL_KNOWN_ENVIRONMENT_PATH, baseUrl).toString());
    const response = yield* client.execute(request).pipe(
      Effect.timeout(timeout),
      Effect.mapError(() => ({ _tag: "unreachable" }) as const),
    );
    // Gateway errors identify stale proxy mappings that pairing may repair.
    if (response.status === 502 || response.status === 503 || response.status === 504) {
      return { _tag: "unreachable" } as const;
    }
    if (response.status === 404) {
      const body = yield* response.text.pipe(
        Effect.timeout(PAIR_PROBE_TIMEOUT),
        Effect.orElseSucceed(() => ""),
      );
      return {
        _tag: body === GO_NOT_FOUND_BODY ? "path-not-mounted" : "not-a-t3-server",
      } as const;
    }
    const descriptor = yield* HttpClientResponse.filterStatusOk(response).pipe(
      Effect.flatMap(HttpClientResponse.schemaBodyJson(ExecutionEnvironmentDescriptor)),
      Effect.mapError(() => ({ _tag: "not-a-t3-server" }) as const),
    );
    return { _tag: "descriptor", descriptor } as const;
  },
  Effect.catch((outcome) => Effect.succeed(outcome)),
);

interface DiscoveredPairTarget {
  readonly baseDir: string;
  readonly variant: PairStateVariant;
  readonly state: PersistedServerRuntimeState;
  readonly descriptor: ExecutionEnvironmentDescriptor;
}

const discoverPairTarget = Effect.fn("pair.discoverPairTarget")(function* (
  explicitBaseDir: string | undefined,
  serviceOnly: boolean,
) {
  const bases: Array<string> = [];
  let inLinkedWorktree = false;
  const hasExplicitBaseDir = explicitBaseDir !== undefined && explicitBaseDir.trim().length > 0;
  if (hasExplicitBaseDir) {
    bases.push(yield* resolveBaseDir(explicitBaseDir));
  } else {
    // Same precedence as dev-runner: inside a linked worktree only its own
    // `.t3` counts. Minting opens the target database with this checkout's
    // migrations, so falling back to the shared home could migrate the live
    // install with unreleased schema.
    const worktreeHome = yield* resolveWorktreeT3Home(yield* HostProcess.WorkingDirectory);
    if (worktreeHome !== undefined) {
      bases.push(worktreeHome);
      inLinkedWorktree = true;
    } else {
      const envHome = yield* Config.String("T3CODE_HOME").pipe(Config.option);
      bases.push(yield* resolveBaseDir(Option.getOrUndefined(envHome)));
    }
  }

  const checkedStatePaths: Array<string> = [];
  for (const baseDir of new Set(bases)) {
    for (const variant of ["userdata", "dev"] as const) {
      if (serviceOnly && variant === "dev") continue;
      const derivedPaths = yield* ServerConfig.deriveServerPaths(
        baseDir,
        variant === "dev" ? DEV_VARIANT_PLACEHOLDER_URL : undefined,
        {},
      );
      const statePath = derivedPaths.serverRuntimeStatePath;
      checkedStatePaths.push(statePath);
      const state = yield* readPersistedServerRuntimeState(statePath);
      if (Option.isNone(state)) {
        continue;
      }
      // A dead server's port may be reused; do not mint tokens in its old database for another server.
      if ((serviceOnly && state.value.devUrl !== undefined) || !isProcessAlive(state.value.pid)) {
        continue;
      }
      const probed = yield* probeEnvironmentDescriptor(state.value.origin);
      if (probed._tag !== "descriptor") {
        continue;
      }
      return {
        baseDir,
        variant,
        state: state.value,
        descriptor: probed.descriptor,
      } satisfies DiscoveredPairTarget;
    }
  }
  const baseDirArgs = hasExplicitBaseDir ? ["--base-dir", explicitBaseDir] : [];
  return yield* new NoRunningServerError({
    checkedStatePaths,
    inLinkedWorktree,
    serveCommand: (yield* resolveHostCliCommand("serve", baseDirArgs)).command,
    connectCommand: (yield* resolveHostCliCommand("connect", baseDirArgs)).command,
  });
});

/** Use the discovered state directory, independent of ambient config variables. */
const makePairServerConfig = Effect.fn(function* (input: {
  readonly target: DiscoveredPairTarget;
  readonly logLevel: ServerConfig.ServerConfig["Service"]["logLevel"];
}) {
  const { baseDir, variant, state } = input.target;
  // Worktree dev servers can use `userdata`; only the recorded devUrl marks a dev server.
  const devUrl = state.devUrl !== undefined ? new URL(state.devUrl) : undefined;
  const derivedPaths = yield* ServerConfig.deriveServerPaths(
    baseDir,
    variant === "dev" ? DEV_VARIANT_PLACEHOLDER_URL : undefined,
    {},
  );
  return ServerConfig.make({
    logLevel: input.logLevel,
    traceMinLevel: "Info",
    traceTimingEnabled: false,
    traceBatchWindowMs: 1_000,
    traceMaxBytes: 10 * 1024 * 1024,
    traceMaxFiles: 10,
    otlpTracesUrl: undefined,
    otlpMetricsUrl: undefined,
    otlpLogsUrl: undefined,
    otlpTracesExport: DEFAULT_SIGNAL_EXPORT,
    otlpMetricsExport: DEFAULT_SIGNAL_EXPORT,
    otlpLogsExport: DEFAULT_SIGNAL_EXPORT,
    otelEnvironment: OtelEnvironment.none,
    mode: "web",
    port: state.port,
    host: state.host,
    cwd: process.cwd(),
    baseDir,
    ...derivedPaths,
    staticDir: undefined,
    devUrl,
    devAllowedOrigins: [],
    noBrowser: true,
    startupPresentation: "headless",
    desktopBootstrapToken: undefined,
    desktopTelemetryFd: undefined,
    desktopBrowserFd: undefined,
    desktopBrowserControlFd: undefined,
    desktopTelemetryControlFd: undefined,
    resourceMonitorPath: undefined,
    autoBootstrapProjectFromCwd: false,
    logWebSocketEvents: false,
    tailscaleServeEnabled: false,
    tailscaleServePort: DEFAULT_TAILSCALE_SERVE_PORT,
  });
});

const awaitEnvironmentDescriptor = Effect.fn(function* (baseUrl: string) {
  let last: EnvironmentProbeResult = { _tag: "unreachable" };
  for (let attempt = 0; attempt < TAILSCALE_PROBE_ATTEMPTS; attempt += 1) {
    last = yield* probeEnvironmentDescriptor(baseUrl, TAILSCALE_CERTIFICATE_TIMEOUT);
    if (last._tag === "descriptor") {
      return last;
    }
    if (attempt + 1 < TAILSCALE_PROBE_ATTEMPTS) yield* Effect.sleep(TAILSCALE_PROBE_RETRY_DELAY);
  }
  return last;
});

const inspectTailscalePairingRoute = Effect.fn("pair.inspectTailscalePairingRoute")(
  function* (input: { readonly target: DiscoveredPairTarget; readonly servePort: number }) {
    const status = yield* readTailscaleStatus.pipe(
      Effect.mapError((cause) =>
        isTailscaleOffError(cause)
          ? new TailscaleOffError()
          : new TailscaleUnavailableError({ cause }),
      ),
    );
    if (status.stopped) {
      return yield* new TailscaleStoppedError();
    }
    if (status.needsLogin || (status.running === false && status.magicDnsName === null)) {
      return yield* new TailscaleOffError();
    }
    if (status.magicDnsName === null) {
      return yield* new MagicDnsNameMissingError();
    }
    // Without the capability `tailscale serve` blocks on an enablement URL
    // until it times out, which names neither the setting nor where to change it.
    if (status.httpsServeEnabled === false) {
      return yield* new TailscaleServeNotEnabledError();
    }
    const baseUrl = buildTailscaleHttpsBaseUrl({
      magicDnsName: status.magicDnsName,
      servePort: input.servePort,
    });

    // Only unreachable ports, free Serve roots or this environment's mappings are safe to reconfigure.
    const existing = yield* probeEnvironmentDescriptor(baseUrl);
    if (existing._tag === "descriptor") {
      if (existing.descriptor.environmentId !== input.target.descriptor.environmentId) {
        return yield* new ServesOtherEnvironmentError({ servePort: input.servePort });
      }
      // A dev backend also answers /.well-known, but /pair needs the web origin.
      if (input.target.state.devUrl === undefined) {
        return {
          baseUrl,
          running: status.running,
          address: status.tailnetIpv4Addresses[0],
          localTarget: null,
        };
      }
    }
    if (existing._tag === "not-a-t3-server") {
      return yield* new ServePortOccupiedError({ servePort: input.servePort });
    }
    // A listener the Serve config does not show may have sent the 404, and publishing would hide it.
    // Publishing would also end another app's Funnel on this port.
    if (existing._tag === "path-not-mounted") {
      const shareable = yield* readTailscaleServePortIsShareable(input.servePort).pipe(
        Effect.mapError((cause) => new TailscaleUnavailableError({ cause })),
      );
      if (!shareable) {
        return yield* new ServePortOccupiedError({ servePort: input.servePort });
      }
    }

    const localTarget = resolveTailscaleLocalTarget(input.target.state);
    if (isDevServerNotProxiableError(localTarget)) {
      return yield* localTarget;
    }
    // The probe above fails whenever this host cannot reach its own MagicDNS name, so the Serve
    // config, not the probe, decides whether the port is free.
    const holder = yield* readTailscaleServeRootHolder(input.servePort, {
      host: (localTarget.localHost ?? "127.0.0.1").replace(/^\[|\]$/gu, ""),
      port: localTarget.localPort,
    }).pipe(Effect.mapError((cause) => new TailscaleUnavailableError({ cause })));
    if (holder === "other") {
      return yield* new ServePortOccupiedError({ servePort: input.servePort });
    }
    return {
      baseUrl,
      running: status.running,
      address: status.tailnetIpv4Addresses[0],
      localTarget,
    };
  },
);

const publishTailscalePairingRoute = Effect.fn("pair.publishTailscalePairingRoute")(
  function* (input: {
    readonly target: DiscoveredPairTarget;
    readonly servePort: number;
    readonly baseUrl: string;
    readonly localTarget: { readonly localPort: number; readonly localHost?: string };
  }) {
    const { baseUrl, localTarget } = input;
    const notes: Array<string> = [];
    const platform = yield* HostProcess.Platform;
    yield* ensureTailscaleServe({
      localPort: localTarget.localPort,
      servePort: input.servePort,
      ...(localTarget.localHost !== undefined ? { localHost: localTarget.localHost } : {}),
    }).pipe(
      Effect.mapError((cause) => {
        const diagnostic =
          cause._tag === "TailscaleCommandExitError" ? cause.stderrDiagnostic : undefined;
        if (diagnostic === "unsupported-target" && localTarget.localHost !== undefined) {
          return new TailscaleServeTargetRefusedError({ localHost: localTarget.localHost });
        }
        // Only Linux tailscaled has an operator; elsewhere a denial needs another fix.
        if (diagnostic === "permission-denied" && platform === "linux") {
          return new TailscaleOperatorRequiredError({ cause });
        }
        return new TailscaleServeFailedError({ servePort: input.servePort, cause });
      }),
    );
    notes.push(
      `Tailscale Serve now maps ${baseUrl} to this server and persists across restarts. Remove it with \`tailscale serve --https=${String(input.servePort)} --set-path=/ off\`.`,
    );

    const probed = yield* awaitEnvironmentDescriptor(baseUrl).pipe(
      Effect.timeoutOrElse({
        duration: TAILSCALE_CERTIFICATE_TIMEOUT,
        orElse: () => Effect.succeed({ _tag: "unreachable" } as const),
      }),
    );
    if (probed._tag === "descriptor") {
      if (probed.descriptor.environmentId !== input.target.descriptor.environmentId) {
        return yield* new ServesOtherEnvironmentError({ servePort: input.servePort });
      }
    } else {
      notes.push(
        "The HTTPS endpoint has not answered yet. First use can take a moment while Tailscale provisions certificates.",
      );
    }
    return { notes, verified: probed._tag === "descriptor" };
  },
);

const mintPairingLink = Effect.fn("pair.mintPairingLink")(function* (input: {
  readonly config: ServerConfig.ServerConfig["Service"];
  readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
  readonly ttl: Option.Option<Duration.Duration>;
  readonly label: Option.Option<string>;
  readonly devices: number;
}) {
  return yield* Effect.gen(function* () {
    const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth;
    return yield* environmentAuth.createPairingLink({
      scopes: input.scopes,
      subject: "one-time-token",
      deviceLimit: input.devices,
      label: Option.getOrElse(input.label, () => "t3 pair"),
      ...(Option.isSome(input.ttl) ? { ttl: input.ttl.value } : {}),
    });
  }).pipe(
    Effect.provide(
      EnvironmentAuth.layerRuntime.pipe(
        Layer.provide(ServerConfig.layer(input.config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, input.config.logLevel)),
      ),
    ),
  );
});

interface PairRouteFlags {
  readonly discover?: boolean;
  readonly autoPair: Option.Option<number>;
  readonly baseDir: Option.Option<string>;
  readonly tailscale: boolean;
  readonly tailscaleServePort: number;
  readonly devices: Option.Option<number>;
  readonly ttl: Option.Option<Duration.Duration>;
  readonly serviceOnly?: boolean;
}

const preparePairing = Effect.fn("pair.preparePairing")(function* (flags: PairRouteFlags) {
  if (Option.isSome(flags.autoPair) && (!flags.tailscale || Option.isSome(flags.devices))) {
    return yield* new CliError.UserError({
      cause: "auto-pair",
      userMessage: "Use --auto-pair with --tailscale and omit --devices.",
    });
  }
  if (flags.discover && !flags.tailscale) {
    return yield* new CliError.UserError({
      cause: "discover",
      userMessage: "Use --tailscale with --discover to advertise a verified HTTPS host.",
    });
  }
  if (
    (Option.isSome(flags.autoPair) || Option.getOrElse(flags.devices, () => 1) > 1) &&
    Option.isSome(flags.ttl)
  ) {
    const ttlMs = Duration.toMillis(flags.ttl.value);
    if (ttlMs <= 0 || ttlMs > Duration.toMillis(Duration.hours(1))) {
      return yield* new CliError.UserError({
        cause: "ttl",
        userMessage: "For multiple devices, choose a positive --ttl of at most one hour.",
      });
    }
  }
  const explicitBaseDir = Option.getOrUndefined(flags.baseDir);
  const discover = discoverPairTarget(explicitBaseDir, flags.serviceOnly === true);
  const target = yield* flags.serviceOnly
    ? discover.pipe(
        Effect.retry({
          schedule: Schedule.spaced("500 millis"),
          times: 20,
          while: (error) => error._tag === "NoRunningServerError",
        }),
      )
    : discover;
  // Each protocol keeps auth in its own database, so a token minted here
  // for another protocol's server would never be accepted by it. Refuse
  // before any local layer opens (and migrates) that database.
  const serverProtocolVersion = target.descriptor.orchestrationProtocolVersion ?? 1;
  if (serverProtocolVersion !== ORCHESTRATION_PROTOCOL_VERSION) {
    const platform = yield* HostProcess.Platform;
    const baseDirArgs =
      explicitBaseDir !== undefined && explicitBaseDir.trim().length > 0
        ? ` --base-dir ${hostShellWord(platform, explicitBaseDir)}`
        : "";
    return yield* new IncompatibleServerProtocolError({
      serverVersion: target.descriptor.serverVersion,
      serverProtocolVersion,
      pairCommand: `npx t3@${target.descriptor.serverVersion} pair${baseDirArgs}`,
    });
  }

  const notes: Array<string> = [];
  if (flags.tailscale) {
    // Serve stays on after this command exits, so refuse before turning it on.
    const policy = yield* ManagedPolicy.ManagedPolicy.pipe(Effect.provide(ManagedPolicy.layer));
    if (!ManagedLimits.allowsRemoteClients(policy)) {
      return yield* ManagedLimits.refuseRemoteClients(
        policy,
        "so Tailscale Serve cannot be turned on",
      );
    }
    const route = yield* inspectTailscalePairingRoute({
      target,
      servePort: flags.tailscaleServePort,
    });
    if (Option.isSome(flags.autoPair)) {
      if (target.state.devUrl || !isLoopbackHost(target.state.host ?? "127.0.0.1")) {
        return yield* new CliError.UserError({
          cause: "auto-pair",
          userMessage:
            "QR-free pairing needs a loopback-only host. Set T3CODE_HOST=127.0.0.1 in service.env and restart the service, or pair with a QR code.",
        });
      }
      const owner = pairingOwner(
        yield* readTailscaleStatusJson.pipe(
          Effect.mapError((cause) => new TailscaleUnavailableError({ cause })),
        ),
        new URL(route.baseUrl).origin,
      );
      if (!owner) {
        return yield* new CliError.UserError({
          cause: "auto-pair",
          userMessage: "QR-free pairing needs a personal Tailscale login on an untagged device.",
        });
      }
      return { target, baseUrl: route.baseUrl, route, notes, ownerId: owner.ownerId };
    }
    return { target, baseUrl: route.baseUrl, route, notes };
  }
  const pairingBaseUrl = resolveDirectPairingBaseUrl(target.state, yield* HostProcess.Platform);
  if (isLoopbackHost(new URL(pairingBaseUrl).hostname)) {
    const upCommand = yield* resolveHostCliHint(
      "up",
      Option.filter(flags.baseDir, (dir) => dir.trim().length > 0),
    );
    notes.push(
      `This URL is only reachable from this machine. To reach it from your other devices, run \`${upCommand}\`, or re-run with --tailscale.`,
    );
  } else if (target.state.privateNetworkOnly) {
    notes.push(
      "This URL works only from this machine's local network. From elsewhere, re-run with --tailscale or use T3 Connect.",
    );
  }
  if (target.variant === "dev" && target.state.devUrl === undefined) {
    notes.push(
      "This dev server did not record its web URL; restart it so pairing can go through the web origin.",
    );
  }
  return { target, baseUrl: pairingBaseUrl, route: null, notes };
});

const encodePairingJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const checkPairing = Effect.fn("pair.checkPairing")(function* (
  flags: PairRouteFlags & { readonly json: boolean },
) {
  const blocked = (reason: string, next: string) =>
    Effect.succeed({
      ready: false,
      reason,
      ...(reason === "tailscale-off" ? { tailscaleRunning: false } : {}),
      next,
    });
  const result = yield* preparePairing(flags).pipe(
    Effect.map(({ route, notes, target }) => {
      const willConfigureServe = route !== null && route.localTarget !== null;
      const next = Option.isSome(flags.autoPair)
        ? "Omit --check to open a limited pairing window for your own Tailscale devices."
        : willConfigureServe
          ? "In a private terminal, omit --check and --json to configure persistent Tailscale Serve and show the pairing QR code."
          : "In a private terminal, omit --check and --json to show the pairing QR code.";
      return {
        ready: true,
        reason: "ready",
        ...(Option.isSome(flags.autoPair) ? { autoPair: flags.autoPair.value } : {}),
        ...(Option.isSome(flags.devices) ? { devices: flags.devices.value } : {}),
        ...(route
          ? {
              tailscaleRunning: route.running,
              willConfigureServe,
              host: new URL(route.baseUrl).origin,
              environmentId: target.descriptor.environmentId,
            }
          : {}),
        next: [route?.running ? "Tailscale is on." : null, ...notes, next]
          .filter(Boolean)
          .join(" "),
      };
    }),
    Effect.catchTags({
      NoRunningServerError: (error) =>
        blocked(
          "server-not-running",
          `Start T3 Code on this computer with \`${error.serveCommand}\`.`,
        ),
      IncompatibleServerProtocolError: () =>
        blocked(
          "incompatible-server",
          "Use a CLI version that matches the running T3 Code server.",
        ),
      ManagedPolicyRefusedError: (error) => blocked("policy-blocked", error.message),
      TailscaleUnavailableError: (error) => blocked("tailscale-unavailable", error.message),
      TailscaleOffError: (error) => blocked("tailscale-off", error.message),
      TailscaleStoppedError: (error) => blocked("tailscale-off", error.message),
      MagicDnsNameMissingError: (error) => blocked("magicdns-missing", error.message),
      TailscaleServeNotEnabledError: (error) => blocked("https-disabled", error.message),
      ServesOtherEnvironmentError: (error) => blocked("other-environment", error.message),
      ServePortOccupiedError: (error) => blocked("port-in-use", error.message),
      DevServerNotProxiableError: () =>
        blocked("unsupported-dev-url", "Pair without --tailscale or use a plain HTTP dev server."),
    }),
  );
  yield* Console.log(flags.json ? encodePairingJson(result) : result.next);
});

const ttlFlag = Flag.String("ttl").pipe(
  Flag.withSchema(TtlFromString),
  Flag.withDescription(
    "Token TTL, for example `5m`, `1h`, or `15 minutes`. Defaults to 5 minutes. Multiple devices allow at most one hour.",
  ),
  Flag.optional,
);

const labelFlag = Flag.String("label").pipe(
  Flag.withDescription("Optional label shown in the server's connections list."),
  Flag.optional,
);

export const printPairing = Effect.fn("pair.printPairing")(function* (
  flags: PairRouteFlags & {
    readonly scopes: ReadonlyArray<AuthEnvironmentScope>;
    readonly label: Option.Option<string>;
    readonly repairFor?: Option.Option<string>;
    readonly json: boolean;
  },
) {
  const devices = Option.getOrElse(flags.devices, () => 1);
  if (
    Option.isSome(flags.autoPair) &&
    (flags.scopes.length !== AuthStandardClientScopes.length ||
      AuthStandardClientScopes.some((scope) => !flags.scopes.includes(scope)))
  ) {
    return yield* new CliError.UserError({
      cause: "scope",
      userMessage:
        "QR-free pairing grants standard device access. Use a pairing link for custom scopes.",
    });
  }
  const logLevel = Option.getOrElse(yield* GlobalFlag.LogLevel, () => "Warn" as const);
  const prepared = yield* preparePairing(flags);
  const { target, baseUrl, route, notes } = prepared;
  const repairFor = flags.repairFor && Option.getOrUndefined(flags.repairFor);
  if (
    repairFor !== undefined &&
    (!route || repairFor !== target.descriptor.environmentId || target.state.devUrl)
  ) {
    return yield* new CliError.UserError({
      cause: "repair-for",
      userMessage: "The running AK Code environment does not match the requested Tailscale target.",
    });
  }
  let verified = route !== null;
  if (route?.localTarget) {
    const result = yield* publishTailscalePairingRoute({
      target,
      baseUrl,
      servePort: flags.tailscaleServePort,
      localTarget: route.localTarget,
    });
    notes.push(...result.notes);
    verified = result.verified;
  }
  if (repairFor !== undefined && Option.isNone(flags.autoPair)) {
    const host = new URL(baseUrl).origin;
    yield* Console.log(
      flags.json
        ? encodePairingJson({ host, environmentId: repairFor, verified })
        : verified
          ? "Verified " + host
          : "Waiting for HTTPS at " + host,
    );
    return;
  }
  const config = yield* makePairServerConfig({ target, logLevel });
  if (Option.isSome(flags.autoPair)) {
    const host = new URL(baseUrl).origin;
    if (
      !verified ||
      !("ownerId" in prepared) ||
      !prepared.ownerId ||
      (yield* readTailscaleServeRootHolder(flags.tailscaleServePort, {
        host: target.state.host ?? "127.0.0.1",
        port: target.state.port,
      }).pipe(Effect.orElseSucceed(() => "unknown" as const))) !== "ours"
    ) {
      return yield* new CliError.UserError({
        cause: "auto-pair",
        userMessage:
          "Could not verify Tailscale Serve for this host. Check the HTTPS route and run t3 pair --tailscale --auto-pair again with a device count.",
      });
    }
    const ttl = Option.getOrElse(flags.ttl, () => Duration.minutes(5));
    const expiresAt = DateTime.addDuration(yield* DateTime.now, ttl);
    const window = yield* TailscalePairing.openWindow({
      ownerId: prepared.ownerId,
      host,
      deviceLimit: flags.autoPair.value,
      expiresAt,
    }).pipe(
      Effect.provide(
        SqlitePersistence.layerCliConfig.pipe(Layer.provide(ServerConfig.layer(config))),
      ),
    );
    const expires = DateTime.formatIso(expiresAt);
    yield* Console.log(
      flags.json
        ? encodePairingJson({ host, remaining: window.remaining, expiresAt: expires, notes })
        : [
            ...notes,
            `Your Tailscale devices can pair with ${host} until ${expires} (${window.remaining} devices).`,
            "On each device, open Add environment → Tailscale and confirm this computer.",
            "Run t3 pair --auto-pair-status to see remaining places or t3 pair --stop-auto-pair to close pairing.",
          ].join("\n"),
    );
    if (flags.discover) yield* announcePairing(baseUrl, route?.address, expiresAt);
    return { baseUrl, verified, expiresAt, id: window.id };
  }
  const issued = yield* mintPairingLink({
    config,
    scopes: flags.scopes,
    ttl: flags.ttl,
    label: flags.label,
    devices,
  });
  const pairingUrl = buildPairingUrl(baseUrl, issued.credential);
  yield* Console.log(
    flags.json
      ? encodePairingJson({
          pairingUrl,
          appLink: buildPairingAppLink(pairingUrl),
          expiresAt: DateTime.formatIso(issued.expiresAt),
          ...(devices > 1 ? { devices, id: issued.id } : {}),
          notes,
        })
      : formatPairOutput({
          serverLabel: target.descriptor.label,
          origin: target.state.origin,
          pairingUrl,
          token: issued.credential,
          expiresAt: issued.expiresAt,
          devices,
          notes,
        }),
  );
  if (flags.discover) {
    yield* announcePairing(baseUrl, verified ? route?.address : undefined, issued.expiresAt);
  }
  return { baseUrl, verified, expiresAt: issued.expiresAt, id: issued.id };
});

export const pairCommand = Command.make("pair", {
  baseDir: baseDirFlag,
  scopes: authScopesFlag(AuthStandardClientScopes),
  ttl: ttlFlag,
  label: labelFlag,
  repairFor: Flag.String("repair-for").pipe(
    Flag.withDescription(
      "Repair Tailscale HTTPS only for this environment ID. Does not issue a code.",
    ),
    Flag.optional,
  ),
  autoPairStatus: Flag.Boolean("auto-pair-status").pipe(
    Flag.withDescription("Show how many Tailscale devices can still pair."),
    Flag.withDefault(false),
  ),
  stopAutoPair: Flag.Boolean("stop-auto-pair").pipe(
    Flag.withDescription("Close QR-free pairing. Already paired devices stay signed in."),
    Flag.withDefault(false),
  ),
  check: Flag.Boolean("check").pipe(
    Flag.withDescription("Check pairing readiness without changing Serve or issuing a link."),
    Flag.withDefault(false),
  ),
  json: Flag.Boolean("json").pipe(
    Flag.withDescription("Print JSON. Without --check the output includes a secret pairing link."),
    Flag.withDefault(false),
  ),
  ...pairRouteFlags,
}).pipe(
  Command.withDescription(
    "Pair a device with a running T3 Code server by QR code, or check readiness with --check.",
  ),
  Command.withExamples([
    {
      command: "t3 pair --tailscale --check --json",
      description: "Check this host for scripts and agents without creating a link.",
    },
    {
      command: "t3 pair --tailscale --devices 3",
      description: "Scan one expiring code on up to three devices.",
    },
  ]),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (
        Option.isSome(flags.repairFor) &&
        (!flags.tailscale ||
          flags.check ||
          flags.autoPairStatus ||
          flags.stopAutoPair ||
          flags.discover ||
          Option.isSome(flags.devices))
      ) {
        return yield* new CliError.UserError({
          cause: "repair-for",
          userMessage: "Use --repair-for with --tailscale and a running environment.",
        });
      }
      if (flags.stopAutoPair || flags.autoPairStatus) {
        if (
          flags.check ||
          (flags.stopAutoPair && flags.autoPairStatus) ||
          flags.discover ||
          Option.isSome(flags.autoPair) ||
          Option.isSome(flags.devices)
        ) {
          return yield* new CliError.UserError({
            cause: "auto-pair",
            userMessage: "Choose one pairing operation at a time.",
          });
        }
        const { target } = yield* preparePairing({ ...flags, tailscale: false });
        const config = yield* makePairServerConfig({ target, logLevel: "Warn" });
        const database = SqlitePersistence.layerCliConfig.pipe(
          Layer.provide(ServerConfig.layer(config)),
        );
        if (flags.stopAutoPair)
          yield* TailscalePairing.closeWindow().pipe(Effect.provide(database));
        const window = Option.getOrNull(
          yield* TailscalePairing.readWindow().pipe(Effect.provide(database)),
        );
        const result = window
          ? {
              remaining: window.remaining,
              host: window.host,
              expiresAt: DateTime.formatIso(window.expiresAt),
            }
          : { remaining: 0 };
        return yield* Console.log(
          flags.json
            ? encodePairingJson(result)
            : window
              ? `${window.host} can pair ${window.remaining} more devices until ${DateTime.formatIso(window.expiresAt)}.`
              : "QR-free pairing is closed.",
        );
      }
      if (flags.check) return yield* checkPairing(flags);
      yield* printPairing(flags);
    }),
  ),
);
