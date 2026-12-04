import {
  AuthRelayConfigureScope,
  AuthRelayReadScope,
  AuthRelayWriteScope,
  type EnvironmentCloudLinkStateResult,
  type EnvironmentConnectReachability,
  formatConnectReachable,
  type RelayClientInstallProgressEvent,
  type RelayClientInstallProgressStage,
  SpacetimeLinkUnavailableError,
} from "@t3tools/contracts";
import * as RelayClient from "@t3tools/shared/relayClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import { Command, Flag, GlobalFlag, Prompt } from "effect/cli";
import { FetchHttpClient, HttpClient } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BootService from "../cloud/bootService.ts";
import * as CliTokenManager from "../cloud/CliTokenManager.ts";
import { spacetimeDatabaseConfig, spacetimeUrlConfig } from "../cloud/config.ts";
import { formatReachabilityFailure } from "../cloud/ConnectReachability.ts";
import { cloudCliOAuthConfig } from "../cloud/publicConfig.ts";
import { readRemoteAccessDesired, setRemoteAccessDesired } from "../cloud/RemoteAccess.ts";
import * as RelayTracing from "../cloud/relayTracing.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import * as SpacetimeRelay from "../relay/SpacetimeRelay.ts";
import {
  isProcessAlive,
  readLiveServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import { resolveHostCliHint } from "./invocation.ts";
import * as CliService from "./service.ts";

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

export const headlessFlag = Flag.Boolean("headless").pipe(
  Flag.withDescription(
    "Sign in with a URL and code on any device. Automatic without a terminal or over SSH.",
  ),
  Flag.withDefault(false),
);

/**
 * Inside an SSH session there is no local browser to complete the loopback
 * OAuth callback, so the device authorization grant is the only flow that
 * can work.
 */
const headlessSessionConfig = Config.all({
  sshConnection: Config.String("SSH_CONNECTION").pipe(Config.option),
  sshTty: Config.String("SSH_TTY").pipe(Config.option),
}).pipe(
  Config.map(({ sshConnection, sshTty }) => Option.isSome(sshConnection) || Option.isSome(sshTty)),
);

const showDeviceAuthorizationPrompt = (prompt: CliTokenManager.DeviceAuthorizationPrompt) =>
  Console.log(formatDeviceAuthorizationPrompt(prompt));

function formatDeviceAuthorizationPrompt(
  prompt: CliTokenManager.DeviceAuthorizationPrompt,
): string {
  const minutes = Math.max(1, Math.round(Duration.toMinutes(prompt.expiresIn)));
  return [
    "Sign in to T3 Connect. Open on any device:",
    `  ${prompt.verificationUriComplete ?? prompt.verificationUri}`,
    `Code: ${prompt.userCode}`,
    `Waiting for approval. Expires in ${minutes} min. Ctrl+C cancels.`,
  ].join("\n");
}

/** Returns the connected account identity, if the flow could determine one. */
const authorizeCli = Effect.fn("cloud.cli.authorize")(function* (options: {
  readonly headless: boolean;
}) {
  const tokens = yield* CliTokenManager.CloudCliTokenManager;
  // Without a terminal, no key press can open a browser, so sign in with a code.
  const useOutOfBandOAuth =
    options.headless ||
    (yield* headlessSessionConfig) ||
    !(process.stdin.isTTY && process.stdout.isTTY);
  if (!useOutOfBandOAuth) {
    const authorization = yield* tokens.get;
    if (authorization._tag === "Authorized") {
      return authorization.token.identity ?? null;
    }
  }
  const existing = yield* tokens.getExisting.pipe(
    Effect.catchTags({
      CloudCliCredentialRefreshError: () =>
        Console.log("T3 Connect sign-in expired. Sign in again.").pipe(Effect.as(Option.none())),
    }),
  );
  if (Option.isSome(existing)) {
    return existing.value.identity ?? null;
  }
  const { token, identity } = yield* CliTokenManager.deviceAuthorizationLogin(
    showDeviceAuthorizationPrompt,
  ).pipe(
    Effect.mapError((cause) =>
      CliTokenManager.isCloudCliTokenManagerError(cause)
        ? cause
        : new CliTokenManager.CloudCliAuthorizationError({ cause }),
    ),
  );
  yield* tokens.store(token);
  return identity;
});

type ConnectTunnel = EnvironmentCloudLinkStateResult["tunnel"];

interface CloudCliStatus {
  /** Remote access is wanted; the server brings it up once the environment is linked. */
  readonly desired: boolean;
  readonly authenticated: boolean;
  /** Linked to an account, as the running server says or as last recorded. */
  readonly linked: boolean;
  /** The Spacetime server and database, when configured. */
  readonly relay: string | null;
  readonly relayClient: RelayClient.RelayClientStatus;
  /** `null` when no server answered, or none was asked because remote access is off. */
  readonly tunnel: ConnectTunnel | null;
  /** `null` unless a running server checked its linked tunnel end to end. */
  readonly reachability: EnvironmentConnectReachability | null;
}

function formatRelayClientStatus(executable: RelayClient.RelayClientStatus): ReadonlyArray<string> {
  switch (executable.status) {
    case "available": {
      const source =
        executable.source === "path"
          ? "PATH"
          : executable.source === "managed"
            ? "managed install"
            : "configured override";
      return [
        `  Relay client: available via ${source}`,
        `    Path: ${executable.executablePath}`,
        `    Version: ${executable.version}`,
      ];
    }
    case "missing":
      return ["  Relay client: not installed"];
    case "unsupported":
      return [
        `  Relay client: unsupported on ${executable.platform}-${executable.arch}`,
        `    Managed version: ${executable.version}`,
      ];
  }
}

/** The commands T3 Connect's status tells people to run, keeping `--base-dir`. */
interface ConnectHints {
  readonly link: string;
  readonly status: string;
  readonly serviceStatus: string;
}

const resolveConnectHints = Effect.fn("cloud.cli.resolve_connect_hints")(function* (
  baseDir: Option.Option<string>,
) {
  return {
    link: yield* resolveHostCliHint("connect link", baseDir),
    status: yield* resolveHostCliHint("connect status", baseDir),
    serviceStatus: yield* resolveHostCliHint("service status", baseDir),
  } satisfies ConnectHints;
});

/** Whether other devices can reach this machine, from the server's live check when it ran one. */
function formatReachability(
  linked: boolean,
  tunnel: ConnectTunnel,
  reachability: EnvironmentConnectReachability | null,
  hints: ConnectHints,
) {
  if (!linked || tunnel.status === "off" || reachability === null) {
    return formatTunnelProblem({ linked, tunnel }, hints);
  }
  return reachability.status === "reachable"
    ? `✓ Other devices can reach this machine · ${formatConnectReachable(reachability)}`
    : formatReachabilityFailure(reachability);
}

/** Why the running server's tunnel does not let other devices in yet. */
function formatTunnelProblem(
  state: { readonly linked: boolean; readonly tunnel: ConnectTunnel },
  hints: ConnectHints,
) {
  if (!state.linked) {
    return `✕ This environment is not linked to a T3 Connect account\n  Fix: run \`${hints.link}\`.`;
  }
  switch (state.tunnel.status) {
    case "ready":
      return `✓ Tunnel ready${state.tunnel.hostname ? ` · ${state.tunnel.hostname}` : ""}`;
    case "provisioning":
      return `✕ The T3 Connect tunnel is still starting\n  Fix: run \`${hints.status}\` again in a minute.`;
    case "error":
      return `✕ The T3 Connect tunnel failed\n  ${state.tunnel.error ?? "No reason was given."}\n  Fix: restart the server, then run \`${hints.status}\`.`;
    case "off":
      return `✕ The T3 Connect tunnel is off\n  Fix: run \`${hints.serviceStatus}\`, then \`${hints.status}\`.`;
  }
}

function formatCloudStatus(
  status: CloudCliStatus,
  commands: ConnectHints,
  options?: { readonly json?: boolean },
): string {
  if (options?.json) {
    return JSON.stringify(status, null, 2);
  }

  // A link made in the desktop, web, or mobile app needs no CLI credential.
  const nextStep =
    status.desired && status.linked
      ? undefined
      : !status.authenticated
        ? `Run \`${commands.link}\` to authorize and enable T3 Connect.`
        : !status.desired
          ? `Run \`${commands.link}\` to enable T3 Connect.`
          : `Run \`${commands.link}\` to link the environment and turn on its tunnel.`;

  return [
    "T3 Connect",
    `  Exposure: ${status.desired ? "enabled" : "disabled"}`,
    `  Authorization: ${
      status.authenticated ? "stored credential" : status.linked ? "not needed, linked" : "missing"
    }`,
    `  Environment link: ${status.linked ? "linked" : "not linked"}`,
    `  Relay: ${status.relay ?? "not configured"}`,
    ...formatRelayClientStatus(status.relayClient),
    ...(!status.desired
      ? []
      : status.tunnel === null
        ? [
            "",
            `No running server answered, so the tunnel was not checked. Check the background service with \`${commands.serviceStatus}\`.`,
          ]
        : ["", formatReachability(status.linked, status.tunnel, status.reachability, commands)]),
    ...(nextStep ? ["", `Next: ${nextStep}`] : []),
  ].join("\n");
}

const CLOUD_CLI_LIVE_SERVER_TIMEOUT = Duration.seconds(5);

const confirmRelayClientInstall = (version: string) =>
  Prompt.run(
    Prompt.Confirm({
      message: `The T3 relay client is required for T3 Connect. Download and install version ${version}?`,
      initial: false,
    }),
  );

function relayClientInstallProgressMessage(stage: RelayClientInstallProgressStage): string {
  switch (stage) {
    case "checking":
      return "Checking existing installation";
    case "waiting_for_lock":
      return "Waiting for installation lock";
    case "downloading":
      return "Downloading";
    case "verifying":
      return "Verifying download";
    case "installing":
      return "Installing";
    case "validating":
      return "Validating executable";
    case "activating":
      return "Activating installation";
  }
}

const reportRelayClientInstallProgress = (event: RelayClientInstallProgressEvent) =>
  event.type === "progress"
    ? Console.log(`Relay client: ${relayClientInstallProgressMessage(event.stage)}...`)
    : Effect.void;

export const acquireRelayClientForLink = Effect.fn("cloud.cli.acquire_relay_client_for_link")(
  function* <ConfirmError, ConfirmContext>(
    relayClient: RelayClient.RelayClient["Service"],
    confirmInstall: (version: string) => Effect.Effect<boolean, ConfirmError, ConfirmContext>,
    reportProgress: (event: RelayClientInstallProgressEvent) => Effect.Effect<void>,
  ) {
    const executable = yield* relayClient.resolve;
    if (executable.status === "available") {
      return Option.some(executable);
    }
    if (executable.status === "unsupported") {
      return Option.some(yield* relayClient.installWithProgress(reportProgress));
    }
    if (!(yield* confirmInstall(executable.version))) {
      return Option.none();
    }
    return Option.some(yield* relayClient.installWithProgress(reportProgress));
  },
);

type LiveCloudActionResult =
  | { readonly status: "not-running" }
  | { readonly status: "server-gone" }
  | { readonly status: "succeeded" }
  | { readonly status: "failed"; readonly cause: Cause.Cause<unknown> };

/** Asks the running server, if any, to unlink or to turn remote access on. */
const runLiveCloudAction = Effect.fn("cloud.cli.run_live_action")(function* (
  action: "unlink" | "enable-remote-access",
) {
  const config = yield* ServerConfig.ServerConfig;
  const runtimeState = yield* readPersistedServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) {
    return { status: "not-running" } satisfies LiveCloudActionResult;
  }
  // A killed server leaves its record behind, and another process may own its port by now.
  if (!isProcessAlive(runtimeState.value.pid)) {
    return { status: "server-gone" } satisfies LiveCloudActionResult;
  }

  const result = yield* Effect.exit(
    RunningServer.serverClient(runtimeState.value.origin, [
      action === "unlink" ? AuthRelayWriteScope : AuthRelayConfigureScope,
    ]).pipe(
      Effect.flatMap((client) =>
        action === "unlink"
          ? client.connect.unlink({ headers: {} })
          : client.connect.remoteAccess({ headers: {}, payload: { enabled: true } }),
      ),
      Effect.timeout(CLOUD_CLI_LIVE_SERVER_TIMEOUT),
      Effect.scoped,
    ),
  );
  return Exit.isSuccess(result)
    ? ({ status: "succeeded" } satisfies LiveCloudActionResult)
    : ({ status: "failed", cause: result.cause } satisfies LiveCloudActionResult);
});

/** Asks the running server for its link and tunnel state. `null` when no server answers. */
const readLiveLinkState = Effect.fn("cloud.cli.read_live_link_state")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) return null;
  return yield* RunningServer.serverClient(runtimeState.value.origin, [AuthRelayReadScope]).pipe(
    Effect.flatMap((client) => client.connect.linkState({ headers: {} })),
    Effect.timeout(CLOUD_CLI_LIVE_SERVER_TIMEOUT),
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );
});

// One check probes the endpoint, the tunnel edge, and Tailscale, each with its own timeout.
const CLOUD_CLI_REACHABILITY_TIMEOUT = Duration.seconds(30);
const CLOUD_CLI_REACHABILITY_WAIT = Duration.seconds(60);
const CLOUD_CLI_REACHABILITY_RETRY = Duration.seconds(5);

/** Asks the running server to check T3 Connect now. `null` when no server answers. */
const checkLiveReachability = Effect.fn("cloud.cli.check_live_reachability")(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const runtimeState = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
  if (Option.isNone(runtimeState)) return null;
  return yield* RunningServer.serverClient(runtimeState.value.origin, [AuthRelayReadScope]).pipe(
    Effect.flatMap((client) => client.connect.checkReachability({ headers: {} })),
    Effect.timeout(CLOUD_CLI_REACHABILITY_TIMEOUT),
    Effect.scoped,
    Effect.orElseSucceed(() => null),
  );
});

function formatAlertBox(text: string): string {
  const lines = text.split("\n");
  const width = Math.max(...lines.map((line) => line.length));
  const color = process.stdout.isTTY === true && !process.env.NO_COLOR;
  const red = (line: string) => (color ? `\x1b[1;31m${line}\x1b[0m` : line);
  return [
    `┌${"─".repeat(width + 2)}┐`,
    ...lines.map((line) => `│ ${line.padEnd(width)} │`),
    `└${"─".repeat(width + 2)}┘`,
  ]
    .map(red)
    .join("\n");
}

/**
 * Waits for the server that `t3 connect` just started to prove other devices
 * can reach it, so a broken tunnel fails setup instead of looking green.
 */
export const waitForReachability = Effect.fn("cloud.cli.wait_for_reachability")(function* (
  baseDir: Option.Option<string>,
) {
  yield* Console.log("Checking T3 Connect...");
  const deadline =
    (yield* Clock.currentTimeMillis) + Duration.toMillis(CLOUD_CLI_REACHABILITY_WAIT);
  let state: EnvironmentCloudLinkStateResult | null = null;
  let reachability: EnvironmentConnectReachability | null = null;
  while (true) {
    state = (yield* readLiveLinkState()) ?? state;
    // The check reports `not_linked` until the server has applied the tunnel config.
    if (state?.linked && state.tunnel.status !== "off") {
      reachability = (yield* checkLiveReachability()) ?? reachability;
      if (reachability?.status === "reachable") {
        yield* Console.log("✓ T3 Connect is reachable.");
        return;
      }
    }
    if ((yield* Clock.currentTimeMillis) >= deadline) break;
    yield* Effect.sleep(CLOUD_CLI_REACHABILITY_RETRY);
  }
  const hints = yield* resolveConnectHints(baseDir);
  yield* Console.error(
    formatAlertBox(
      state === null
        ? `✕ Could not check T3 Connect\n  The T3 server on this machine did not answer.\n  Fix: run \`${hints.serviceStatus}\`, then \`${hints.status}\`.`
        : formatReachability(state.linked, state.tunnel, reachability, hints),
    ),
  );
  yield* Effect.sync(() => {
    process.exitCode = 1;
  });
});

type ForgetLinksResult = { readonly status: "not-configured" } | { readonly status: "forgotten" };

type CloudDisconnectOperation = "live-server-unlink" | "forget-environment-links";

const logCloudDisconnectFailure = (
  operation: CloudDisconnectOperation,
  clearAuthorization: boolean,
  cause: Cause.Cause<unknown>,
) =>
  Effect.logWarning("T3 Connect disconnect operation failed.").pipe(
    Effect.annotateLogs({
      operation,
      clearAuthorization,
      cause: Cause.pretty(cause),
    }),
  );

// Without a server to do it, drop the links over this environment's own
// Spacetime identity. An environment that never reached Spacetime has none.
const forgetLinksDirectly = Effect.fn("cloud.cli.forget_links")(function* () {
  const target = yield* SpacetimeRelay.cliConnectionTarget;
  if (!target) {
    return { status: "not-configured" } satisfies ForgetLinksResult;
  }
  yield* SpacetimeRelay.withEnvironmentConnection(target, ({ conn }) =>
    SpacetimeRelay.call("forget_links", () => conn.reducers.forgetLinks({})),
  ).pipe(Effect.provide(ServerEnvironment.layer));
  yield* SpacetimeRelay.forgetLinkedAccount;
  return { status: "forgotten" } satisfies ForgetLinksResult;
});

/** Prints the local disconnect outcome, then whether the account links were removed. */
export const reportCloudDisconnectResults = Effect.fn("cloud.cli.report_disconnect_results")(
  function* (input: {
    readonly clearAuthorization: boolean;
    readonly liveResult: LiveCloudActionResult;
    readonly forgetResult: Exit.Exit<ForgetLinksResult, unknown>;
  }) {
    if (input.liveResult.status === "failed") {
      yield* logCloudDisconnectFailure(
        "live-server-unlink",
        input.clearAuthorization,
        input.liveResult.cause,
      );
      yield* Console.warn(
        "T3 Connect is disabled, but the running server could not finish unlinking.\nRestart that server to apply it.",
      );
    } else {
      yield* Console.log("T3 Connect is disabled locally.");
      // A killed server cannot stop the connector it started, and nothing adopts it on restart.
      if (input.liveResult.status === "server-gone") {
        yield* Console.warn(
          "The server that ran T3 Connect is gone, but its cloudflared process may still be running.\nStop that process if it is.",
        );
      }
    }

    if (Exit.isFailure(input.forgetResult)) {
      yield* logCloudDisconnectFailure(
        "forget-environment-links",
        input.clearAuthorization,
        input.forgetResult.cause,
      );
      yield* Console.warn(
        input.clearAuthorization
          ? "Could not remove this environment's account links before signing out.\nThe stored CLI authorization was still removed locally."
          : "Could not remove this environment's account links yet.\nRun `t3 connect unlink` again when Live agents is reachable, or unlink this machine under Live agents in Settings → Environments on another device.",
      );
    } else if (input.forgetResult.value.status === "forgotten") {
      yield* Console.log(
        "Unlinked this environment from every account, including phones and browsers using Live agents.",
      );
    }
  },
);

export const disconnectCloud = Effect.fn("cloud.cli.disconnect")(function* (options: {
  readonly clearAuthorization: boolean;
}) {
  yield* setRemoteAccessDesired(false);
  const liveResult = yield* runLiveCloudAction("unlink");
  // The running server forgets the links itself when it unlinks.
  const forgetResult =
    liveResult.status === "succeeded"
      ? Exit.succeed({ status: "forgotten" } satisfies ForgetLinksResult)
      : yield* Effect.exit(forgetLinksDirectly());

  if (options.clearAuthorization) {
    const tokens = yield* CliTokenManager.CloudCliTokenManager;
    yield* tokens.clear;
  }

  yield* reportCloudDisconnectResults({
    clearAuthorization: options.clearAuthorization,
    liveResult,
    forgetResult,
  });

  if (options.clearAuthorization) {
    yield* Console.log(
      "Signed out of T3 Connect locally.\nThe background service is managed separately with `t3 service`.",
    );
  }
  return liveResult;
});

export const runCloudCommand = Effect.fn("cloud.cli.run_cloud_command")(function* <A, E>(
  flags: { readonly baseDir: Option.Option<string> },
  run: Effect.Effect<
    A,
    E,
    | ServerSecretStore.ServerSecretStore
    | CliTokenManager.CloudCliTokenManager
    | RelayClient.RelayClient
    | EnvironmentAuth.EnvironmentAuth
    | BootService.BootService
    | SecureRandom.SecureRandom
    | FileSystem.FileSystem
    | Path.Path
    | HttpClient.HttpClient
    | Prompt.Environment
    | ServerConfig.ServerConfig
    | ServerEnvironment.ServerEnvironmentIdentity
    | ManagedPolicy.ManagedPolicy
    // Only reaching Spacetime needs it, to resolve the environment's label.
    | ChildProcessSpawner.ChildProcessSpawner
  >,
  options?: {
    readonly quietLogs?: boolean;
  },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, options);
  const minimumLogLevel = options?.quietLogs ? "Error" : config.logLevel;
  const layerRuntime = Layer.mergeAll(
    ServerSecretStore.layer,
    CliTokenManager.layer.pipe(
      Layer.provide(ServerSecretStore.layer),
      Layer.provide(ExternalLauncher.layer),
    ),
    RelayClient.layerCloudflared({ baseDir: config.baseDir }),
    EnvironmentAuth.layerRuntime,
    CliService.layer(config),
    RelayTracing.layerHeadlessRelayClient.pipe(Layer.provide(ManagedPolicy.layer)),
  ).pipe(
    Layer.provideMerge(FetchHttpClient.layer),
    Layer.provideMerge(ServerConfig.layer(config)),
    Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
  );
  return yield* run.pipe(Effect.provide(layerRuntime));
});

/** Status, unlink, and logout stay available so a machine can leave Connect the policy turned off. */
export const requireConnectAllowed = Effect.gen(function* () {
  const policy = yield* ManagedPolicy.ManagedPolicy;
  if (!ManagedLimits.allowsConnect(policy)) {
    return yield* ManagedLimits.refuseConnect(policy);
  }
});

const connectedAs = (identity: string | null): string => (identity ? ` as ${identity}` : "");

function formatRelayClientReady(version: string): string {
  return `✓ Relay client ready · cloudflared ${version}`;
}

/**
 * Why the CLI's access token can't redeem a link as the account, or null.
 * Spacetime derives identities from a JWT's (iss, sub), so the token must be
 * a JWT from the same Clerk instance as the account's browser sessions.
 * Clerk's docs don't list its OAuth access token claims, so this checks.
 */
export function accountTokenProblem(accessToken: string, issuer: string): string | null {
  const parts = accessToken.split(".");
  const payload = parts.length === 3 ? Base64Url.decodeString(parts[1]!) : null;
  if (!payload || payload._tag !== "Success") {
    return "The T3 Connect sign-in returned an opaque access token. Set the Clerk OAuth application's access token format to JWT.";
  }
  let issued: unknown;
  try {
    issued = (JSON.parse(payload.success) as { iss?: unknown }).iss;
  } catch {}
  return issued === issuer
    ? null
    : `The T3 Connect access token was issued by ${String(issued)}, not ${issuer}.`;
}

// Links the environment's Spacetime identity to the signed-in account: the
// environment offers a one-time remote code over its own connection, and the
// CLI redeems it signed in as the account with its Clerk access token.
const linkEnvironmentAccount = Effect.fn("cloud.cli.link_environment_account")(function* () {
  const tokens = yield* CliTokenManager.CloudCliTokenManager;
  const cliToken = yield* tokens.getExisting;
  if (Option.isNone(cliToken)) {
    return yield* new CliTokenManager.CloudCliAuthorizationError({
      cause: "No stored T3 Connect authorization.",
    });
  }
  const target = yield* SpacetimeRelay.cliConnectionTarget;
  if (!target) {
    return yield* new SpacetimeLinkUnavailableError({
      message: "Remote access needs Live agents. Set T3CODE_SPACETIME_URL and try again.",
    });
  }
  const issuer = new URL((yield* cloudCliOAuthConfig).tokenEndpoint).origin;
  const problem = accountTokenProblem(cliToken.value.accessToken, issuer);
  if (problem) return yield* new SpacetimeLinkUnavailableError({ message: problem });
  const linkCode = yield* SpacetimeRelay.withEnvironmentConnection(target, ({ conn }) =>
    SpacetimeRelay.offerLinkCode(conn, { session: "", remote: true }).pipe(
      Effect.mapError(
        (error) =>
          new SpacetimeLinkUnavailableError({
            message: `Live agents at ${target.url} refused the link offer: ${SpacetimeRelay.callErrorMessage(error)}`,
          }),
      ),
    ),
  ).pipe(Effect.provide(ServerEnvironment.layer));
  yield* SpacetimeRelay.acceptLinkCode(target, cliToken.value.accessToken, linkCode);
  // So `t3 connect status` shows the link before a server has connected.
  yield* SpacetimeRelay.markLinked;
});

const linkEnvironmentForConnect = Effect.fn("cloud.cli.link_environment")(function* (options: {
  readonly headless: boolean;
  /** For `t3 up`, where the user already chose T3 Connect: install it quietly, without asking. */
  readonly installRelayClient?: boolean;
}) {
  const relayClient = yield* RelayClient.RelayClient;
  const installed = yield* acquireRelayClientForLink(
    relayClient,
    options.installRelayClient === true ? () => Effect.succeed(true) : confirmRelayClientInstall,
    options.installRelayClient === true
      ? (event) =>
          event.type === "progress" && event.stage === "downloading"
            ? Console.log("Installing the T3 Connect relay client...")
            : Effect.void
      : reportRelayClientInstallProgress,
  );
  if (Option.isNone(installed)) {
    yield* Console.log("T3 Connect setup cancelled. The relay client was not installed.");
    return null;
  }
  if (options.installRelayClient !== true) {
    yield* Console.log(formatRelayClientReady(installed.value.version));
  }

  const identity = yield* authorizeCli(options);
  yield* linkEnvironmentAccount();
  // A running server turns remote access on at once; otherwise it does on start.
  const live = yield* runLiveCloudAction("enable-remote-access");
  if (live.status !== "succeeded") {
    yield* setRemoteAccessDesired(true);
  }
  if (live.status === "failed") {
    yield* Effect.logWarning("Could not enable remote access on the running server.", {
      cause: Cause.pretty(live.cause),
    });
    yield* Console.warn("Restart the running T3 server to bring remote access up.");
  }
  return { identity, server: live.status } as const;
});
export { linkEnvironmentForConnect };

/** What `t3 connect link` says to do next; null when the running server took the link. */
export function connectLinkNextStep(
  server: LiveCloudActionResult["status"],
  hints: { readonly serve: string; readonly restart: string },
) {
  switch (server) {
    case "succeeded":
      return null;
    case "failed":
      return `A T3 Code server is already running. Restart it to make this machine reachable: run \`${hints.restart}\` for the background service, or stop the server and start it again.`;
    case "not-running":
    case "server-gone":
      return `Start the server with \`${hints.serve}\` to make this machine reachable.`;
  }
}

const connectLoginCommand = Command.make("login", {
  ...projectLocationFlags,
  headless: headlessFlag,
}).pipe(
  Command.withDescription("Authorize the T3 Connect CLI without enabling remote access."),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        yield* requireConnectAllowed;
        yield* Console.log("T3 Connect\n");
        const identity = yield* authorizeCli(flags);
        yield* Console.log(`✓ Signed in${connectedAs(identity)}`);
      }),
    ),
  ),
);

const connectLinkCommand = Command.make("link", {
  ...projectLocationFlags,
  headless: headlessFlag,
}).pipe(
  Command.withDescription(
    "Link this environment to your T3 Connect account and turn on remote access.",
  ),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        yield* requireConnectAllowed;
        yield* Console.log("T3 Connect\n");
        const linked = yield* linkEnvironmentForConnect(flags);
        if (linked) {
          const next = connectLinkNextStep(linked.server, {
            serve: yield* resolveHostCliHint("serve", flags.baseDir),
            restart: yield* resolveHostCliHint("service restart", flags.baseDir),
          });
          yield* Console.log(
            next === null
              ? `✓ Authorized${connectedAs(linked.identity)}\n\nThe running server is bringing remote access up.`
              : `✓ Authorized${connectedAs(linked.identity)}\n\nNext\n  ${next}`,
          );
        }
      }),
    ),
  ),
);

const connectStatusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Show T3 Connect setup and the running server's tunnel."),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        const relayClient = yield* RelayClient.RelayClient;
        const tokens = yield* CliTokenManager.CloudCliTokenManager;
        const [desired, authenticated, linkedMarker, executable] = yield* Effect.all(
          [
            readRemoteAccessDesired,
            tokens.hasCredential,
            SpacetimeRelay.readLinkedMarker,
            relayClient.resolve,
          ],
          { concurrency: "unbounded" },
        );
        // The desktop, web, and mobile apps share the remote access setting, so
        // a link made there shows here too. Only a wanted tunnel is worth asking about.
        const live = desired ? yield* readLiveLinkState() : null;
        const reachability =
          live?.linked && live.tunnel.status !== "off" ? yield* checkLiveReachability() : null;
        const url = yield* spacetimeUrlConfig;
        const relay = Option.isSome(url)
          ? `${url.value} (database ${yield* spacetimeDatabaseConfig})`
          : null;
        const status: CloudCliStatus = {
          desired,
          authenticated,
          linked: live?.linked ?? linkedMarker,
          relay,
          relayClient: executable,
          tunnel: live?.tunnel ?? null,
          reachability,
        };
        const commands = yield* resolveConnectHints(flags.baseDir);
        yield* Console.log(formatCloudStatus(status, commands, { json: flags.json }));
      }),
      {
        quietLogs: flags.json,
      },
    ),
  ),
);

const connectUnlinkCommand = Command.make("unlink", {
  ...projectLocationFlags,
}).pipe(
  Command.withDescription(
    "Disable T3 Connect and unlink this environment from every account, including Live agents on phones, while retaining the stored authorization.",
  ),
  Command.withHandler((flags) =>
    runCloudCommand(flags, disconnectCloud({ clearAuthorization: false })),
  ),
);

const connectLogoutCommand = Command.make("logout", {
  ...projectLocationFlags,
}).pipe(
  Command.withDescription(
    "Disable T3 Connect, unlink this environment from every account, and clear the stored CLI authorization.",
  ),
  Command.withHandler((flags) =>
    runCloudCommand(flags, disconnectCloud({ clearAuthorization: true })),
  ),
);

// `t3 connect` itself is `t3 up --connect`, in up.ts.
export const connectSubcommands = [
  connectLoginCommand,
  connectLinkCommand,
  connectStatusCommand,
  connectUnlinkCommand,
  connectLogoutCommand,
] as const;
