import { AuthRelayReadScope, AuthRelayWriteScope } from "@t3tools/contracts/auth";
import {
  type EnvironmentConnectReachability,
  EnvironmentHttpApi,
  formatConnectReachable,
} from "@t3tools/contracts/environmentHttp";
import type {
  RelayClientInstallProgressEvent,
  RelayClientInstallProgressStage,
} from "@t3tools/contracts/relayClient";
import { RelayOkResponse } from "@t3tools/contracts/relay";
import { isLocalLoopbackHost } from "@t3tools/shared/hostClassification";
import * as RelayClient from "@t3tools/shared/relayClient";
import { withRelayClientTracing } from "@t3tools/shared/relayTracing";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as Prompt from "effect/cli/Prompt";
import * as CliError from "effect/cli/CliError";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ManagedLimits from "../policy/managedLimits.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BootService from "../cloud/bootService.ts";
import * as CliState from "../cloud/CliState.ts";
import * as CliTokenManager from "../cloud/CliTokenManager.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import * as HostEnrollment from "../cloud/HostEnrollment.ts";
import { formatReachabilityFailure, PUBLICATION_WAIT } from "../cloud/ConnectReachability.ts";
import { filterRelayResponse } from "../cloud/relayResponse.ts";
import {
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINK_REVOKED,
  CLOUD_LINKED_USER_ID,
  isAgentActivityPublishingEnabledValue,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import { relayUrlConfig } from "../cloud/publicConfig.ts";
import * as RelayTracing from "../cloud/relayTracing.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ExternalLauncher from "../process/externalLauncher.ts";
import {
  isProcessAlive,
  readLiveServerRuntimeState,
  readPersistedServerRuntimeState,
} from "../serverRuntimeState.ts";
import { projectLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";
import { resolveHostCliHint } from "./invocation.ts";
import * as CliService from "./service.ts";
import { printJson } from "./thread.ts";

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

const authorizeCli = Effect.fn("cloud.cli.authorize")(function* (options: {
  readonly headless: boolean;
  /** Sign in again when the stored credential doesn't say which account it belongs to. */
  readonly confirmAccount?: boolean;
}) {
  const tokens = yield* CliTokenManager.CloudCliTokenManager;
  const isUsable = (token: CliTokenManager.PersistedToken) =>
    options.confirmAccount !== true || token.cloudUserId !== undefined;
  // Without a terminal, no key press can open a browser, so sign in with a code.
  const useOutOfBandOAuth =
    options.headless ||
    (yield* headlessSessionConfig) ||
    !(process.stdin.isTTY && process.stdout.isTTY);
  if (!useOutOfBandOAuth) {
    const authorization = yield* tokens.get;
    if (authorization._tag === "Authorized" && isUsable(authorization.token)) {
      return authorization.token;
    }
  }
  const existing = yield* tokens.getExisting.pipe(
    Effect.catchTags({
      CloudCliCredentialRefreshError: () =>
        Console.log("T3 Connect sign-in expired. Sign in again.").pipe(Effect.as(Option.none())),
    }),
  );
  if (Option.isSome(existing)) {
    if (isUsable(existing.value)) return existing.value;
    yield* Console.log(
      "The stored sign-in does not name its account. Sign in again to confirm it.",
    );
  }
  const { token } = yield* CliTokenManager.deviceAuthorizationLogin(
    showDeviceAuthorizationPrompt,
  ).pipe(
    Effect.mapError((cause) =>
      CliTokenManager.isCloudCliTokenManagerError(cause)
        ? cause
        : new CliTokenManager.CloudCliAuthorizationError({ cause }),
    ),
  );
  yield* tokens.store(token);
  return token;
});

function bytesToString(value: Uint8Array): string {
  return new TextDecoder().decode(value);
}

function stringToBytes(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

interface CloudCliStatus {
  readonly desired: boolean;
  readonly authenticated: boolean;
  readonly linked: boolean;
  readonly revoked: boolean;
  /** Null when the CLI sign-in doesn't say which account it belongs to. */
  readonly accountMismatch: boolean | null;
  readonly cloudUserId: string | null;
  readonly authorizedCloudUserId: string | null;
  readonly relayUrl: string | null;
  readonly publishAgentActivity: boolean;
  readonly relayClient: RelayClient.RelayClientStatus;
  readonly linkMode: CliState.CliDesiredLinkMode;
  /** `null` when no server answered the live check, or none ran because no tunnel is wanted. */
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

function formatCloudStatus(
  status: CloudCliStatus,
  commands: {
    readonly link: string;
    readonly serviceStatus: string;
    readonly confirmAccount: string | null;
  },
  recovery: string | null,
  json: boolean,
): string {
  if (json) return JSON.stringify(status, null, 2);

  const provisioned = status.revoked
    ? "removed from T3 Connect"
    : status.accountMismatch
      ? "provisioned (different account)"
      : status.linked
        ? "provisioned"
        : status.desired && status.authenticated
          ? "pending server startup"
          : "not provisioned";
  const publishOnly = status.desired && status.linkMode === "publish_only";
  const summary = [
    "T3 Connect",
    `  Exposure: ${publishOnly ? "publish-only" : status.desired ? "enabled" : "disabled"}`,
    `  Authorization: ${status.authenticated ? "stored credential" : "missing"}`,
    `  Environment link: ${provisioned}`,
    `  Relay: ${status.relayUrl ?? "not provisioned"}`,
    `  Publish agent activity: ${status.publishAgentActivity ? "enabled" : "disabled"}`,
    ...formatRelayClientStatus(status.relayClient),
  ];
  if (recovery) {
    return [
      ...summary,
      "",
      `! Account mismatch: this environment is linked to ${status.cloudUserId}, but the stored CLI sign-in is ${status.authorizedCloudUserId}.`,
      ...(status.reachability?.status === "reachable"
        ? [
            `  The tunnel is still connected under ${status.cloudUserId}, not ${status.authorizedCloudUserId}.`,
          ]
        : []),
      "",
      recovery,
    ].join("\n");
  }

  // An app-made link needs no CLI credential once provisioned.
  const nextStep =
    status.desired && status.linked && !status.revoked
      ? undefined
      : !status.authenticated
        ? `Run \`${commands.link}\` to authorize and enable T3 Connect.`
        : status.revoked
          ? `Run \`${commands.link}\` to link this environment again.`
          : !status.desired
            ? `Run \`${commands.link}\` to enable T3 Connect.`
            : publishOnly
              ? "Start T3 to provision the environment link."
              : "Start T3 to provision the environment link and launch its managed tunnel.";

  return [
    ...summary,
    ...(commands.confirmAccount === null
      ? []
      : [
          "",
          `! The stored CLI sign-in does not name its account, so it could not be compared with this link (${status.cloudUserId}). Run \`${commands.confirmAccount}\` to confirm it.`,
        ]),
    ...(!status.desired
      ? []
      : publishOnly
        ? [
            "",
            "This link only publishes agent activity. Remote access through T3 Connect is off, so other devices need their own route to this machine, such as LAN or Tailscale.",
          ]
        : status.reachability === null
          ? [
              "",
              `No running server answered, so reachability was not checked. Check the background service with \`${commands.serviceStatus}\`.`,
            ]
          : status.reachability.status === "reachable"
            ? [
                "",
                `✓ Other devices can reach this machine · ${formatConnectReachable(status.reachability)}`,
              ]
            : ["", formatReachabilityFailure(status.reachability)]),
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

const runLiveCloudUnlink = Effect.fn("cloud.cli.run_live_unlink")(function* () {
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
    RunningServer.serverClient(runtimeState.value.origin, [AuthRelayWriteScope]).pipe(
      Effect.flatMap((client) => client.connect.unlink({ headers: {} })),
      Effect.timeout(CLOUD_CLI_LIVE_SERVER_TIMEOUT),
      Effect.scoped,
    ),
  );
  return Exit.isSuccess(result)
    ? ({ status: "succeeded" } satisfies LiveCloudActionResult)
    : ({ status: "failed", cause: result.cause } satisfies LiveCloudActionResult);
});

// One check probes the endpoint, the tunnel edge, and Tailscale, each with its own timeout.
// Room for the server's probes, which run one after another, after its wait for a new address.
const CLOUD_CLI_REACHABILITY_TIMEOUT = Duration.sum(Duration.seconds(30), PUBLICATION_WAIT);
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
export const waitForReachability = Effect.fn("cloud.cli.wait_for_reachability")(function* () {
  yield* Console.log("Checking T3 Connect...");
  const deadline =
    (yield* Clock.currentTimeMillis) + Duration.toMillis(CLOUD_CLI_REACHABILITY_WAIT);
  let last: EnvironmentConnectReachability | null = null;
  while (true) {
    last = (yield* checkLiveReachability()) ?? last;
    if (last?.status === "reachable") {
      yield* Console.log("✓ T3 Connect is reachable.");
      return;
    }
    if ((yield* Clock.currentTimeMillis) >= deadline) break;
    yield* Effect.sleep(CLOUD_CLI_REACHABILITY_RETRY);
  }
  yield* Console.error(
    formatAlertBox(
      last === null
        ? "✕ Could not check T3 Connect\n  The T3 server on this machine did not answer.\n  Fix: run `t3 service status`, then `t3 connect status`."
        : formatReachabilityFailure(last),
    ),
  );
  yield* Effect.sync(() => {
    process.exitCode = 1;
  });
});

type RelayUnlinkResult =
  | { readonly status: "not-authenticated" }
  | { readonly status: "revoked" }
  | { readonly status: "not-linked" };

type CloudDisconnectOperation = "live-server-unlink" | "relay-environment-unlink";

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

const unlinkRelayEnvironment = Effect.fn("cloud.cli.unlink_relay_environment")(function* () {
  const tokens = yield* CliTokenManager.CloudCliTokenManager;
  const token = yield* tokens.getExisting;
  if (Option.isNone(token)) {
    return { status: "not-authenticated" } satisfies RelayUnlinkResult;
  }

  const environment = yield* ServerEnvironment.ServerEnvironmentIdentity;
  const environmentId = yield* environment.getEnvironmentId;
  const relayUrl = yield* relayUrlConfig;
  const httpClient = yield* HttpClient.HttpClient;
  const response = yield* HttpClientRequest.delete(
    `${relayUrl}/v1/client/environment-links/${encodeURIComponent(environmentId)}`,
  ).pipe(
    HttpClientRequest.bearerToken(token.value.accessToken),
    httpClient.execute,
    Effect.flatMap(filterRelayResponse),
    Effect.flatMap(HttpClientResponse.schemaBodyJson(RelayOkResponse)),
    withRelayClientTracing,
  );
  return response.ok
    ? ({ status: "revoked" } satisfies RelayUnlinkResult)
    : ({ status: "not-linked" } satisfies RelayUnlinkResult);
});

/**
 * Prints the local disconnect outcome, then whether the relay record was revoked.
 * A missing CLI login or a failed relay DELETE leaves that record registered, so
 * those outcomes warn to deregister it from the T3 Connect account page.
 */
const reportCloudDisconnectResults = Effect.fn("cloud.cli.report_disconnect_results")(
  function* (input: {
    readonly baseDir: Option.Option<string>;
    readonly clearAuthorization: boolean;
    readonly liveResult: LiveCloudActionResult;
    readonly relayResult: Exit.Exit<RelayUnlinkResult, unknown>;
  }) {
    if (input.liveResult.status === "failed") {
      yield* logCloudDisconnectFailure(
        "live-server-unlink",
        input.clearAuthorization,
        input.liveResult.cause,
      );
      yield* Console.warn(
        "T3 Connect is disabled, but the running server could not stop its tunnel.\nRestart that server to stop the connector.",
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

    if (Exit.isFailure(input.relayResult)) {
      yield* logCloudDisconnectFailure(
        "relay-environment-unlink",
        input.clearAuthorization,
        input.relayResult.cause,
      );
      yield* Console.warn(
        input.clearAuthorization
          ? "Could not revoke the relay-side environment record before signing out.\nThe stored CLI authorization was still removed locally."
          : `Could not revoke the relay-side environment record yet.\nRun \`${yield* resolveHostCliHint("connect unlink", input.baseDir)}\` again when the relay is reachable, or deregister it from the T3 Connect page of your T3 account.`,
      );
    } else if (input.relayResult.value.status === "not-authenticated") {
      yield* Console.warn(
        `The relay-side environment record was not revoked.\nDeregister it from the T3 Connect page of your T3 account, or run \`${yield* resolveHostCliHint("connect login", input.baseDir)}\` and retry.`,
      );
    } else if (input.relayResult.value.status === "revoked") {
      yield* Console.log("Revoked the relay-side environment record.");
    }
  },
);

export const disconnectCloud = Effect.fn("cloud.cli.disconnect")(function* (options: {
  readonly baseDir: Option.Option<string>;
  readonly clearAuthorization: boolean;
}) {
  yield* CliState.setCliDesiredCloudLink(false);
  // Drop any open host request first, under its lock, so the server cannot
  // activate it after the live unlink below.
  const hostRequest = yield* HostEnrollment.withHostRequestLock(
    HostEnrollment.removeLocalHostRequestUnlocked(),
  );
  if (hostRequest !== null && HostEnrollment.isActiveHostRequestStatus(hostRequest.status)) {
    yield* HostEnrollment.cancelHostRequest(hostRequest).pipe(
      Effect.provide(EnvironmentKeys.layer),
      Effect.timeout("5 seconds"),
      Effect.ignore,
    );
  }
  const liveResult = yield* runLiveCloudUnlink();
  const relayResult = yield* Effect.exit(unlinkRelayEnvironment());
  yield* CliState.clearPersistedCloudLink;

  if (options.clearAuthorization) {
    const tokens = yield* CliTokenManager.CloudCliTokenManager;
    yield* tokens.clear;
  }

  yield* reportCloudDisconnectResults({ ...options, liveResult, relayResult });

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
    | Signature.Signature
    | FileSystem.FileSystem
    | Path.Path
    | HttpClient.HttpClient
    | Prompt.Environment
    | ServerConfig.ServerConfig
    | ServerEnvironment.ServerEnvironmentIdentity
    | ManagedPolicy.ManagedPolicy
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

const readLinkAccount = Effect.fn("cloud.cli.read_link_account")(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const stored = yield* secrets.get(CLOUD_LINKED_USER_ID);
  if (Option.isNone(stored)) return { cloudUserId: null, revoked: false };
  return {
    cloudUserId: bytesToString(stored.value),
    revoked: Option.isSome(yield* secrets.get(CLOUD_LINK_REVOKED)),
  };
});

/** Null when the sign-in doesn't say which account it belongs to. */
function accountMismatch(
  link: { readonly cloudUserId: string | null; readonly revoked: boolean },
  token: CliTokenManager.PersistedToken | null,
): boolean | null {
  if (link.revoked || link.cloudUserId === null || token === null) return false;
  // Older credentials can hold an opaque access token and only an email.
  return token.cloudUserId === undefined ? null : link.cloudUserId !== token.cloudUserId;
}

const switchAccountHint = Effect.fn("cloud.cli.switch_account_hint")(function* (
  baseDir: Option.Option<string>,
  publishOnly: boolean,
) {
  const unlink = yield* resolveHostCliHint("connect unlink", baseDir);
  const link = yield* resolveHostCliHint(
    "connect link",
    baseDir,
    publishOnly ? ["--publish-only"] : [],
  );
  const switchAccount = `To switch accounts, run \`${unlink}\`, then \`${link}\`. Restart the server if it is running.`;
  if (publishOnly) return switchAccount;
  const publish = yield* resolveHostCliHint("connect publish", baseDir);
  return `${switchAccount} Unlinking disables agent activity publishing. Run \`${publish}\` to turn it back on if needed.`;
});

/** Compares the CLI sign-in with the owner of a link that isn't revoked. */
export const readAccountCheck = Effect.fn("cloud.cli.read_account_check")(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const [owner, stored] = yield* Effect.all(
    [secrets.get(CLOUD_LINKED_USER_ID), CliTokenManager.readStoredToken()],
    { concurrency: "unbounded" },
  );
  const linkedTo = Option.isSome(owner) ? bytesToString(owner.value) : null;
  const token = Option.getOrNull(stored);
  return {
    linkedTo,
    token,
    mismatch: accountMismatch({ cloudUserId: linkedTo, revoked: false }, token),
  };
});

export const accountMismatchError = Effect.fn("cloud.cli.account_mismatch_error")(function* (
  baseDir: Option.Option<string>,
  publishOnly: boolean,
  linkedTo: string | null,
  token: CliTokenManager.PersistedToken | null,
) {
  const account = token?.cloudUserId ?? "an account T3 Connect did not name";
  const who =
    token?.identity && token.identity !== account ? `${token.identity} (${account})` : account;
  return new CliError.UserError({
    cause: "cloud-link-account-mismatch",
    userMessage: `This environment is linked to ${linkedTo}, but you are signed in as ${who}. ${yield* switchAccountHint(baseDir, publishOnly)}`,
  });
});

const linkEnvironmentForConnect = Effect.fn("cloud.cli.link_environment")(function* (options: {
  readonly baseDir: Option.Option<string>;
  readonly headless: boolean;
  readonly publishOnly?: boolean;
  /** For `t3 up`, where the user already chose T3 Connect: install it quietly, without asking. */
  readonly installRelayClient?: boolean;
}) {
  const publishOnly = options.publishOnly ?? false;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const link = yield* readLinkAccount();
  // Check an existing link before offering a download. New hosts can still cancel before signing in.
  const existing =
    link.cloudUserId !== null && !link.revoked
      ? yield* authorizeCli({ headless: options.headless, confirmAccount: true })
      : null;
  if (accountMismatch(link, existing) !== false) {
    return yield* yield* accountMismatchError(
      options.baseDir,
      publishOnly,
      link.cloudUserId,
      existing,
    );
  }
  if (!publishOnly) {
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
  }

  const authorization = existing ?? (yield* authorizeCli(options));
  yield* CliState.setCliDesiredCloudLink(true, publishOnly ? "publish_only" : "managed");
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  yield* secrets.set(CliState.CLOUD_CLI_LINK_REQUESTED_SECRET, stringToBytes("true"));
  if (yield* CliState.dropRevokedCloudLink) {
    yield* Console.log("Replacing the link T3 Connect revoked.");
  }
  if (publishOnly) {
    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, stringToBytes("true"));
  }
  return { identity: authorization.identity ?? null } as const;
});
export { linkEnvironmentForConnect };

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
        const link = yield* readLinkAccount();
        const authorization = yield* authorizeCli({
          headless: flags.headless,
          confirmAccount: link.cloudUserId !== null && !link.revoked,
        });
        yield* Console.log(`✓ Signed in${connectedAs(authorization.identity ?? null)}`);
      }),
    ),
  ),
);

const connectLinkCommand = Command.make("link", {
  ...projectLocationFlags,
  headless: headlessFlag,
  publishOnly: Flag.Boolean("publish-only").pipe(
    Flag.withDescription(
      "Link to publish agent activity only, with no managed tunnel. Reach this environment out of band (e.g. Tailscale).",
    ),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription("Authorize this environment for T3 Connect on next start."),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        yield* requireConnectAllowed;
        yield* Console.log("T3 Connect\n");
        const linked = yield* linkEnvironmentForConnect(flags);
        if (linked) {
          const config = yield* ServerConfig.ServerConfig;
          const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
          const purpose = flags.publishOnly
            ? "publish agent activity (no managed tunnel)"
            : "make this machine reachable";
          const next = Option.isSome(running)
            ? `A T3 Code server is already running. Restart it to ${purpose}: run \`${yield* resolveHostCliHint("service restart", flags.baseDir)}\` for the background service, or stop the server and start it again.`
            : flags.publishOnly
              ? `Start T3 to ${purpose}.`
              : `Start the server with \`${yield* resolveHostCliHint("serve", flags.baseDir)}\` to ${purpose}.`;
          yield* Console.log(`✓ Authorized${connectedAs(linked.identity)}\n\nNext\n  ${next}`);
        }
      }),
    ),
  ),
);

// A revoked link can still have a live connector.
const hasManagedLink = Effect.fn("cli.mcp.hasManagedLink")(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  return (
    Option.isSome(yield* secrets.get(CLOUD_LINKED_USER_ID)) &&
    Option.isSome(yield* secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG)) &&
    Option.isNone(yield* secrets.get(CLOUD_LINK_REVOKED))
  );
});

const mcpUrlCommand = Command.make("url", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("Print the MCP URL of the running server on this machine."),
  Command.withHandler(
    Effect.fn("cli.mcp.url")(function* (flags) {
      const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
        quietLogs: true,
        prepareDirectories: false,
      });
      const running = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath).pipe(
        Effect.provideService(References.MinimumLogLevel, "None"),
      );
      if (Option.isNone(running)) {
        return yield* new CliError.UserError({
          cause: "server-not-running",
          userMessage: `No running T3 Code server uses ${config.baseDir}. Start T3 Code, then retry.`,
        });
      }
      const { origin, connectTunnel } = running.value;
      const client = yield* HttpApiClient.group(EnvironmentHttpApi, {
        group: "metadata",
        httpClient: yield* HttpClient.HttpClient,
        baseUrl: origin,
      });
      yield* client.descriptor().pipe(
        Effect.timeout(CLOUD_CLI_LIVE_SERVER_TIMEOUT),
        Effect.scoped,
        Effect.mapError(
          (cause) =>
            new CliError.UserError({
              cause,
              userMessage: "Could not reach the running T3 Code server.",
            }),
        ),
      );
      const local = new URL(origin);
      const connect =
        connectTunnel !== undefined &&
        isProcessAlive(connectTunnel.pid) &&
        (yield* hasManagedLink().pipe(
          Effect.provide(ServerSecretStore.layer.pipe(Layer.provide(ServerConfig.layer(config)))),
        ));
      const loopback = isLocalLoopbackHost(local.hostname);
      if (!connect && local.protocol !== "https:" && !loopback) {
        return yield* new CliError.UserError({
          cause: "no-mcp-url",
          userMessage: "MCP sign-in requires HTTPS or localhost. Turn on T3 Connect and retry.",
        });
      }
      if (!connect && loopback) {
        yield* Console.error(
          "Only agents on this machine can reach this URL. Turn on T3 Connect for hosted agents.",
        );
      } else if (connect && connectTunnel.unreachable) {
        yield* Console.error("T3 Connect is unreachable. This URL will work when it recovers.");
      }
      const url = connect ? `https://${connectTunnel.hostname}/mcp` : `${local.origin}/mcp`;
      yield* flags.json ? printJson({ url, connect }) : Console.log(url);
    }),
  ),
);

export const mcpCommand = Command.make("mcp").pipe(
  Command.withDescription("Connect outside agents to this environment over MCP."),
  Command.withSubcommands([mcpUrlCommand]),
);

const connectStatusCommand = Command.make("status", {
  ...projectLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show T3 Connect setup and check that other devices can reach this machine.",
  ),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const relayClient = yield* RelayClient.RelayClient;
        const [
          cliDesired,
          managedTunnel,
          cliToken,
          relayCredential,
          linkAccount,
          relayUrl,
          publishAgentActivity,
          executable,
          linkMode,
        ] = yield* Effect.all(
          [
            CliState.readCliDesiredCloudLink,
            secrets.get(CLOUD_ENDPOINT_RUNTIME_CONFIG),
            CliTokenManager.readStoredToken(),
            secrets.get(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
            readLinkAccount(),
            secrets.get(RELAY_URL_SECRET),
            secrets.get(PUBLISH_AGENT_ACTIVITY_SECRET),
            relayClient.resolve,
            CliState.readCliDesiredLinkMode,
          ],
          { concurrency: "unbounded" },
        );
        // A link made in the desktop, web, or mobile app saves the tunnel config but no CLI marker.
        const desired = cliDesired || Option.isSome(managedTunnel);
        // Such a link authorizes the environment with its relay credential, not a CLI sign-in.
        const authenticated = Option.isSome(cliToken) || Option.isSome(relayCredential);
        const token = Option.getOrNull(cliToken);
        // A publish-only link has no tunnel for other devices to reach.
        const reachability =
          desired && linkMode === "managed" ? yield* checkLiveReachability() : null;
        const status: CloudCliStatus = {
          desired,
          authenticated,
          linked: linkAccount.cloudUserId !== null,
          ...linkAccount,
          accountMismatch: accountMismatch(linkAccount, token),
          authorizedCloudUserId: token?.cloudUserId ?? null,
          relayUrl: Option.isSome(relayUrl) ? bytesToString(relayUrl.value) : null,
          publishAgentActivity: isAgentActivityPublishingEnabledValue(
            Option.isSome(publishAgentActivity) ? bytesToString(publishAgentActivity.value) : null,
          ),
          relayClient: executable,
          linkMode,
          reachability,
        };
        const commands = {
          link: yield* resolveHostCliHint("connect link", flags.baseDir),
          serviceStatus: yield* resolveHostCliHint("service status", flags.baseDir),
          confirmAccount:
            status.accountMismatch === null
              ? yield* resolveHostCliHint("connect login", flags.baseDir)
              : null,
        };
        const recovery =
          !flags.json && status.accountMismatch
            ? yield* switchAccountHint(flags.baseDir, linkMode === "publish_only")
            : null;
        yield* Console.log(formatCloudStatus(status, commands, recovery, flags.json));
      }),
      {
        quietLogs: flags.json,
      },
    ),
  ),
);

const connectPublishCommand = Command.make("publish", {
  ...projectLocationFlags,
  disable: Flag.Boolean("disable").pipe(
    Flag.withDescription("Stop publishing agent activity to your mobile clients."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Toggle publishing agent activity (push notifications and Live Activities) to your mobile clients.",
  ),
  Command.withHandler((flags) =>
    runCloudCommand(
      flags,
      Effect.gen(function* () {
        const secrets = yield* ServerSecretStore.ServerSecretStore;
        const tokens = yield* CliTokenManager.CloudCliTokenManager;
        const enabled = !flags.disable;
        if (enabled) yield* requireConnectAllowed;
        yield* secrets.set(
          PUBLISH_AGENT_ACTIVITY_SECRET,
          stringToBytes(enabled ? "true" : "false"),
        );
        if (!enabled) {
          // Cancel unprovisioned publish-only links too, or the next start will recreate them.
          // Managed links also serve the tunnel and must survive.
          const linkedNow = Option.isSome(yield* secrets.get(CLOUD_LINKED_USER_ID));
          if (!linkedNow && (yield* CliState.readCliDesiredLinkMode) === "publish_only") {
            yield* CliState.setCliDesiredCloudLink(false);
            yield* Console.log("Cancelled the pending publish-only T3 Connect link.");
          }
          yield* Console.log("Publishing agent activity disabled.");
          return;
        }

        yield* Console.log("Publishing agent activity enabled.");
        const linked = Option.isSome(yield* secrets.get(CLOUD_LINKED_USER_ID));
        if (linked) {
          return;
        }

        if (!(yield* tokens.hasCredential)) {
          const loginCommand = yield* resolveHostCliHint("connect login", flags.baseDir);
          yield* Console.log(
            `Run \`${loginCommand}\` first so this environment can be authorized to publish.`,
          );
          return;
        }
        // A desired managed link already covers publishing and must not be downgraded.
        if (yield* CliState.readCliDesiredCloudLink) {
          yield* Console.log(
            "A T3 Connect link is already pending. Start T3 to finish provisioning it; publishing starts once it links.",
          );
          return;
        }
        yield* CliState.setCliDesiredCloudLink(true, "publish_only");
        yield* Console.log(
          "Restart T3 to finish authorizing this environment to publish (no managed tunnel is created).",
        );
      }),
    ),
  ),
);

const connectUnlinkCommand = Command.make("unlink", {
  ...projectLocationFlags,
}).pipe(
  Command.withDescription("Disable T3 Connect while retaining the stored authorization."),
  Command.withHandler((flags) =>
    runCloudCommand(flags, disconnectCloud({ baseDir: flags.baseDir, clearAuthorization: false })),
  ),
);

const connectLogoutCommand = Command.make("logout", {
  ...projectLocationFlags,
}).pipe(
  Command.withDescription("Disable T3 Connect and clear the stored CLI authorization."),
  Command.withHandler((flags) =>
    runCloudCommand(flags, disconnectCloud({ baseDir: flags.baseDir, clearAuthorization: true })),
  ),
);

// `t3 connect` itself is `t3 up --connect`, in up.ts.
export const connectSubcommands = [
  connectLoginCommand,
  connectLinkCommand,
  connectPublishCommand,
  connectStatusCommand,
  connectUnlinkCommand,
  connectLogoutCommand,
] as const;
