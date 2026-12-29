import { codexCliSwitch } from "@t3tools/client-runtime/codex-cli-switch";
import { AgentSessionScanResult, AgentSessionSource } from "@t3tools/contracts/agentSessions";
import {
  AuthMcpApprovalDecisionRequest,
  AuthMcpApprovalDetails,
  AuthMcpApprovalError,
  AuthMcpApprovalRedirect,
  AuthMcpAuthorizationRequest,
  AuthProvidersManageScope,
  AuthSessionState,
  AuthTerminalOperateScope,
  type AuthMcpApprovalDecision,
} from "@t3tools/contracts/auth";
import {
  type CommandId,
  type EnvironmentId,
  ProjectId,
  ThreadId,
  GuestShareId,
} from "@t3tools/contracts/baseSchemas";
import { DEFAULT_TERMINAL_ID } from "@t3tools/contracts/terminal";
import {
  GUEST_HISTORY_ROUTE,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  GuestRedeemRequest,
  GuestRouteErrorBody,
} from "@t3tools/contracts/guestShare";
import { GuestStreamEvent } from "@t3tools/contracts/guestStream";
import { OrchestrationV2ThreadHistoryPage } from "@t3tools/contracts/orchestrationV2";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
  withProviderUsageAccess,
} from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { isManagedDriverAllowed } from "@t3tools/contracts/managedPolicy";
import {
  type ProviderAuthResponse,
  type ProviderAuthState,
  type ProviderInstallState,
} from "@t3tools/contracts/providerSetup";
import {
  type ServerConfig as ServerConfigValue,
  type ServerProvider,
} from "@t3tools/contracts/server";
import { type ServerSettings } from "@t3tools/contracts/settings";
import * as Operations from "@t3tools/client-runtime/operations";
import { EnvironmentShells } from "@t3tools/client-runtime/state/shell";
import { findProjectByPath } from "@t3tools/client-runtime/state/projects";
import * as Duration from "effect/Duration";
import { msg } from "gt-i18n";
import { withDetail } from "../i18n/messages.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { desktopBridge } from "../lib/desktop.ts";
import { openInNewTab } from "../lib/openInNewTab.ts";
import * as Environments from "./Environments.ts";
import * as EnvironmentServices from "./EnvironmentServices.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as SettingsCoreApi from "./SettingsCoreApi.ts";
import * as T3Rpc from "./T3Rpc.ts";
import { sparseSettingsReply } from "./serverSettingsWire.ts";

/** What the pairing page needs to word itself: how this environment lets a browser in. */
export interface PairingAuthInfo {
  readonly authenticated: boolean;
  readonly bootstrapMethods: ReadonlyArray<string>;
}

export type McpApprovalAnswer<A> =
  | { readonly kind: "ok"; readonly value: A }
  | { readonly kind: "redirect"; readonly url: string }
  | { readonly kind: "error"; readonly message: string };

/** The computer being set up, as the Welcome page shows it. */
export interface WelcomeEnvironment {
  readonly label: string;
  readonly os: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** Binary paths from settings, so a sign-in command names the binary the server runs. */
  readonly binaryPaths: Readonly<Record<string, string>>;
  /** Where the setup terminal starts. */
  readonly cwd: string;
  /** How each Codex instance is set up: T3 Code's own runtime, or the CLI already there. */
  readonly codexModes: Readonly<Record<string, "managed" | "existing">>;
  /** apps/web's onCodexCli: the ChatGPT connections Set up moves to the Codex CLI. */
  readonly codexCliReady: ReadonlyArray<string>;
  /** Whether this session may turn agents on, install them and sign them in. */
  readonly canManageProviders: boolean;
  readonly canOperateTerminal: boolean;
}

/** Where the Welcome page's install and sign-in commands run. */
// A fixed id: the server keys the welcome page's setup terminal by it.
export const WELCOME_TERMINAL_THREAD_ID = ThreadId.make("onboarding-agent-setup");

/** What the guest page hears on its share's stream. `rejected`: the session is missing or ended. */
export type GuestFrame =
  | { readonly _tag: "event"; readonly event: GuestStreamEvent }
  | { readonly _tag: "rejected" };

const ONBOARDING_FAILURES = {
  authInfo: "Load sign-in options failed",
  welcome: "Load this computer failed",
  updateProvider: "Update agent failed",
  allowUsageAccess: "Save usage access failed",
  runSetupCommand: "Run setup command failed",
  refreshProviders: "Refresh agents failed",
  scanProjects: "Scan projects failed",
  install: "Could not install.",
  signIn: "Could not sign in. Try again.",
  importThreads: "Import threads failed",
  createProject: "Add project failed",
} as const;

/** The UI words these by the underlying failure's own message, as the server sent it. */
class OnboardingRequestError extends Schema.TaggedError<OnboardingRequestError>()(
  "OnboardingRequestError",
  {
    operation: Schema.Literals([
      "authInfo",
      "welcome",
      "updateProvider",
      "allowUsageAccess",
      "runSetupCommand",
      "refreshProviders",
      "scanProjects",
      "install",
      "signIn",
      "importThreads",
      "createProject",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return ONBOARDING_FAILURES[this.operation];
  }
}

const isOnboardingRequestError = Schema.is(OnboardingRequestError);

class PairingTokenMissingError extends Schema.TaggedError<PairingTokenMissingError>()(
  "PairingTokenMissingError",
  {},
) {
  override get message(): string {
    return msg("Enter a pairing token to continue.");
  }
}

export class PairingTokenRejectedError extends Schema.TaggedError<PairingTokenRejectedError>()(
  "PairingTokenRejectedError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return msg("Invalid pairing token. Check the token and try again.");
  }
}

class PairingRequestError extends Schema.TaggedError<PairingRequestError>()("PairingRequestError", {
  status: Schema.NullOr(Schema.Number),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.status === null ? "Pairing request failed" : `Pairing failed with ${this.status}`;
  }
}

const isPairingRequestError = Schema.is(PairingRequestError);

const GuestOperation = Schema.Literals(["redeem", "history", "send"]);

class GuestNameInvalidError extends Schema.TaggedError<GuestNameInvalidError>()(
  "GuestNameInvalidError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return msg("Enter a name on one line.");
  }
}

/** The guest route refused the request with its own user-facing reason. */
export class GuestRequestRefusedError extends Schema.TaggedError<GuestRequestRefusedError>()(
  "GuestRequestRefusedError",
  { operation: GuestOperation, status: Schema.Number, reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

/** `status` is null when the server could not be reached at all. */
class GuestRequestError extends Schema.TaggedError<GuestRequestError>()("GuestRequestError", {
  operation: GuestOperation,
  status: Schema.NullOr(Schema.Number),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.status === null
      ? msg("Could not reach the server.")
      : msg("Something went wrong. Try again.");
  }
}

export class GuestHistoryDecodeError extends Schema.TaggedError<GuestHistoryDecodeError>()(
  "GuestHistoryDecodeError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return msg("Could not load earlier turns. Try again.");
  }
}

type GuestError = GuestRequestRefusedError | GuestRequestError;
type OnboardingError = OnboardingRequestError | Environments.ClientError;

const causeMessage = (cause: unknown): string =>
  typeof cause === "object" && cause !== null && "message" in cause
    ? String(cause.message)
    : String(cause);

/** What the pairing, guest and Welcome pages show: a request's own error message, else ours. */
export const onboardingErrorText = (error: {
  readonly _tag: string;
  readonly message: string;
}): string =>
  isOnboardingRequestError(error)
    ? causeMessage(error.cause)
    : isPairingRequestError(error)
      ? withDetail(msg("Authentication failed."), causeMessage(error.cause))
      : error.message;

export class OnboardingApi extends Context.Service<
  OnboardingApi,
  {
    /** Whether this browser already holds a guest session for the share. */
    readonly guestSession: (shareId: GuestShareId) => Effect.Effect<boolean>;
    /** Spends an invite: the guest's name for the owner, and a session cookie for this browser. */
    readonly guestRedeem: (input: {
      readonly credential: string;
      readonly name: string;
    }) => Effect.Effect<void, GuestNameInvalidError | GuestError>;
    /** The share's server-sent events. Network drops reconnect; a refused session ends it. */
    readonly guestStream: (shareId: GuestShareId) => Stream.Stream<GuestFrame>;
    readonly guestHistory: (input: {
      readonly shareId: GuestShareId;
      readonly cursor: string;
    }) => Effect.Effect<OrchestrationV2ThreadHistoryPage, GuestError | GuestHistoryDecodeError>;
    readonly guestSend: (input: {
      readonly shareId: GuestShareId;
      readonly text: string;
      readonly files: ReadonlyArray<File>;
    }) => Effect.Effect<void, GuestError>;
    readonly authInfo: Effect.Effect<PairingAuthInfo, OnboardingRequestError>;
    /** Exchanges a pairing token or secret for this browser's session cookie, then reconnects. */
    readonly pair: (
      credential: string,
    ) => Effect.Effect<
      void,
      PairingTokenMissingError | PairingTokenRejectedError | PairingRequestError
    >;
    /** The agent sign-in request from the page's query, checked by the environment. */
    readonly mcpApproval: (
      query: Readonly<Record<string, string>>,
    ) => Effect.Effect<McpApprovalAnswer<AuthMcpApprovalDetails>>;
    readonly mcpDecision: (
      query: Readonly<Record<string, string>>,
      decision: AuthMcpApprovalDecision,
    ) => Effect.Effect<McpApprovalAnswer<void>>;
    readonly welcome: Effect.Effect<WelcomeEnvironment, OnboardingError>;
    /** The computer's agents and settings as they change, such as while an agent installs. */
    readonly welcomeUpdates: Stream.Stream<WelcomeEnvironment, OnboardingError>;
    readonly refreshProviders: Effect.Effect<void, OnboardingError>;
    readonly scanProjects: Effect.Effect<AgentSessionScanResult, OnboardingError>;
    /** Allows usage stats from every turned-on agent whose history is scanned and not yet asked. */
    readonly allowUsageAccess: Effect.Effect<void, OnboardingError>;
    readonly onboardingCompleted: Effect.Effect<boolean>;
    readonly completeOnboarding: Effect.Effect<void>;
    /** Opens the setup terminal in `cwd` and types `command` into it. */
    readonly runSetupCommand: (input: {
      readonly cwd: string;
      readonly command: string;
    }) => Effect.Effect<void, OnboardingError>;
    readonly turnOnProvider: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<void, OnboardingError>;
    /** apps/web's Set up: turned on, and a ChatGPT connection moved to the Codex CLI where it can be. */
    readonly setUpProvider: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<void, OnboardingError>;
    readonly installUpdates: (
      instanceId: ProviderInstanceId,
    ) => Stream.Stream<ProviderInstallState, OnboardingError>;
    readonly startInstall: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<ProviderInstallState, OnboardingError>;
    readonly cancelInstall: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly operationId: string;
    }) => Effect.Effect<void, OnboardingError>;
    readonly authUpdates: (
      instanceId: ProviderInstanceId,
    ) => Stream.Stream<ProviderAuthState, OnboardingError>;
    /** Starts a sign-in; its callback goes to the server when this client runs on its machine. */
    readonly startAuth: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly methodId: string | null;
    }) => Effect.Effect<ProviderAuthState, OnboardingError>;
    readonly cancelAuth: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly flowId: string;
    }) => Effect.Effect<void, OnboardingError>;
    readonly respondAuth: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly flowId: string;
      readonly interactionId: string;
      readonly response: ProviderAuthResponse;
    }) => Effect.Effect<void, OnboardingError>;
    readonly completeAuth: (input: {
      readonly instanceId: ProviderInstanceId;
      readonly flowId: string;
      readonly callbackUrl: string;
    }) => Effect.Effect<void, OnboardingError>;
    /** Opens a sign-in page in the user's browser; false when it could not. */
    readonly openSignInPage: (url: string) => Effect.Effect<boolean>;
    /**
     * Brings an agent's past sessions for a project into T3 Code as threads: how many came, and
     * how many could not.
     */
    readonly importThreads: (input: {
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
    }) => Effect.Effect<
      { readonly importedCount: number; readonly skippedCount: number },
      OnboardingError
    >;
    /**
     * apps/web's onboarding project create: with the caller's ids, so a second Start sends the
     * same command, and without creating a missing folder.
     */
    readonly createProject: (input: {
      readonly projectId: ProjectId;
      readonly commandId: CommandId;
      readonly title: string;
      readonly workspaceRoot: string;
    }) => Effect.Effect<void, OnboardingError>;
    /**
     * apps/web's waitForProject: whether the project reached this client's list within
     * `timeout`, so setup can land in it.
     */
    /** apps/web's resolveOnboardingProjectId fallback: the listed project at `path`, if any. */
    readonly projectAt: (
      environmentId: EnvironmentId,
      path: string,
    ) => Effect.Effect<Option.Option<ProjectId>>;
    readonly awaitProject: (
      environmentId: EnvironmentId,
      projectId: ProjectId,
      timeout: Duration.Input,
    ) => Effect.Effect<boolean>;
  }
>()("@t3tools/web-effect/services/OnboardingApi") {}

const UNREACHABLE = msg("Could not reach this environment. Try again.");

export const isImportSource = Schema.is(AgentSessionSource);

const decodeAuthorization = Schema.decodeUnknownEffect(AuthMcpAuthorizationRequest);
const isApprovalError = Schema.is(AuthMcpApprovalError);

/** A rejected request's own message when the server sent one, else a generic one. */
const approvalFailure = Effect.fn("OnboardingApi.approvalFailure")(function* (error: unknown) {
  if (error instanceof HttpClientError.HttpClientError && error.response !== undefined) {
    const body = yield* HttpClientResponse.schemaBodyJson(AuthMcpApprovalError)(
      error.response,
    ).pipe(Effect.option);
    if (body._tag === "Some") return body.value.message;
  }
  return isApprovalError(error) ? error.message : UNREACHABLE;
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Older settings can also keep `enabled: false` inside `config`, which still turns the agent off. */
const turnedOn = (instance: ProviderInstanceConfig): ProviderInstanceConfig => {
  const config = instance.config;
  const configOff = isRecord(config) && config.enabled === false;
  return {
    ...instance,
    enabled: true,
    ...(configOff ? { config: { ...config, enabled: true } } : {}),
  };
};

/** apps/web's onCodexCli: a ChatGPT connection's instance on the Codex CLI; null where it stays. */
const codexCliOf = (
  config: ServerConfigValue,
  instanceId: ProviderInstanceId,
): ProviderInstanceConfig | null => {
  const instance = config.settings.providerInstances[instanceId];
  const offer =
    instance &&
    codexCliSwitch({
      instanceId,
      instance,
      provider: config.providers.find((provider) => provider.instanceId === instanceId),
      policy: config.managedPolicy,
    });
  return offer?.kind === "ready" ? offer.next : null;
};

export const codexModes = (
  settings: ServerSettings,
): Readonly<Record<string, "managed" | "existing">> =>
  Object.fromEntries(
    Object.entries(settings.providerInstances).flatMap(([id, instance]) => {
      if (instance.driver !== "codex") return [];
      const mode = isRecord(instance.config) ? instance.config.setupMode : undefined;
      return mode === "managed" || mode === "existing" ? [[id, mode]] : [];
    }),
  );

const providerBinaryPaths = (settings: unknown): Readonly<Record<string, string>> => {
  const instances =
    typeof settings === "object" && settings !== null && "providerInstances" in settings
      ? (settings as { readonly providerInstances: Record<string, { readonly config?: unknown }> })
          .providerInstances
      : {};
  return Object.fromEntries(
    Object.entries(instances).flatMap(([id, instance]) => {
      const config = instance.config;
      const path =
        typeof config === "object" && config !== null && "binaryPath" in config
          ? (config as { readonly binaryPath: unknown }).binaryPath
          : undefined;
      return typeof path === "string" && path.trim() !== "" ? [[id, path]] : [];
    }),
  );
};

const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const settings = yield* SettingsCoreApi.SettingsCoreApi;
  const serverConfig = yield* ServerConfig.ServerConfig;
  const environments = yield* Environments.Environments;
  const http = rpc.http;

  const authInfo = http.execute(HttpClientRequest.get("/api/auth/session")).pipe(
    Effect.flatMap(HttpClientResponse.schemaBodyJson(AuthSessionState)),
    Effect.map((session) => ({
      authenticated: session.authenticated,
      bootstrapMethods: session.auth.bootstrapMethods,
    })),
    Effect.mapError((cause) => new OnboardingRequestError({ operation: "authInfo", cause })),
  );

  const pair = Effect.fn("OnboardingApi.pair")(function* (credential: string) {
    const trimmed = credential.trim();
    if (trimmed === "") return yield* new PairingTokenMissingError();
    const request = HttpClientRequest.post("/api/auth/browser-session").pipe(
      HttpClientRequest.bodyJsonUnsafe({ credential: trimmed }),
    );
    yield* http.execute(request).pipe(
      Effect.mapError((cause) => {
        const status = cause.response?.status ?? null;
        return status === 401
          ? new PairingTokenRejectedError({ cause })
          : new PairingRequestError({ status, cause });
      }),
    );
    yield* rpc.reset;
  });

  const mcpApproval = Effect.fn("OnboardingApi.mcpApproval")(function* (
    query: Readonly<Record<string, string>>,
  ) {
    return yield* Effect.gen(function* () {
      const authorization = yield* decodeAuthorization(query);
      const request = yield* HttpClientRequest.post("/oauth/mcp/approval").pipe(
        HttpClientRequest.schemaBodyJson(AuthMcpAuthorizationRequest)(authorization),
      );
      const response = yield* http.execute(request);
      const body = yield* HttpClientResponse.schemaBodyJson(
        Schema.Union([AuthMcpApprovalDetails, AuthMcpApprovalRedirect]),
      )(response);
      return "redirectTo" in body
        ? ({ kind: "redirect", url: body.redirectTo } as const)
        : ({ kind: "ok", value: body } as const);
    }).pipe(
      Effect.catch((error) =>
        Effect.map(approvalFailure(error), (message) => ({ kind: "error", message }) as const),
      ),
    );
  });

  const mcpDecision = Effect.fn("OnboardingApi.mcpDecision")(function* (
    query: Readonly<Record<string, string>>,
    decision: AuthMcpApprovalDecision,
  ) {
    return yield* Effect.gen(function* () {
      const authorization = yield* decodeAuthorization(query);
      const request = yield* HttpClientRequest.post("/oauth/mcp/decision").pipe(
        HttpClientRequest.schemaBodyJson(AuthMcpApprovalDecisionRequest)({
          authorization,
          decision,
        }),
      );
      const response = yield* http.execute(request);
      const body = yield* HttpClientResponse.schemaBodyJson(AuthMcpApprovalRedirect)(response);
      return { kind: "redirect", url: body.redirectTo } as const;
    }).pipe(
      Effect.catch((error) =>
        Effect.map(approvalFailure(error), (message) => ({ kind: "error", message }) as const),
      ),
    );
  });

  const scopes = rpc.environmentId.pipe(
    Effect.flatMap(environments.sessionGrants),
    Effect.map((grants) => grants.scopes),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  const welcomeOf = (config: ServerConfigValue, granted: ReadonlyArray<string>) => {
    const policy = config.managedPolicy;
    return {
      label: config.environment.label,
      os: config.environment.platform.os,
      providers: config.providers.filter((provider) =>
        isManagedDriverAllowed(policy, provider.driver),
      ),
      binaryPaths: providerBinaryPaths(config.settings),
      cwd: config.cwd,
      codexModes: codexModes(config.settings),
      codexCliReady: config.providers.flatMap((provider) =>
        codexCliOf(config, provider.instanceId) === null ? [] : [provider.instanceId],
      ),
      canManageProviders: granted.includes(AuthProvidersManageScope),
      canOperateTerminal: granted.includes(AuthTerminalOperateScope),
    };
  };
  const welcome = Effect.gen(function* () {
    const client = yield* rpc.client;
    const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(
      Effect.mapError((cause) => new OnboardingRequestError({ operation: "welcome", cause })),
    );
    return welcomeOf(config, yield* scopes);
  });
  const welcomeUpdates = Stream.unwrap(
    Effect.map(scopes, (granted) =>
      serverConfig.config.pipe(Stream.map((config) => welcomeOf(config, granted))),
    ),
  );

  const upsertInstance = Effect.fn("OnboardingApi.upsertInstance")(function* (
    instanceId: ProviderInstanceId,
    change: (instance: ProviderInstanceConfig, config: ServerConfigValue) => ProviderInstanceConfig,
  ) {
    const client = yield* rpc.client;
    const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(
      Effect.mapError(
        (cause) => new OnboardingRequestError({ operation: "updateProvider", cause }),
      ),
    );
    const id = instanceId;
    const provider = config.providers.find((candidate) => candidate.instanceId === id);
    const current: ProviderInstanceConfig = config.settings.providerInstances[id] ?? {
      driver: provider?.driver ?? ProviderDriverKind.make(instanceId),
    };
    yield* client[WS_METHODS.serverUpdateSettings]({
      ...sparseSettingsReply,
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: id,
        instance: change(current, config),
      },
    }).pipe(
      Effect.mapError(
        (cause) => new OnboardingRequestError({ operation: "updateProvider", cause }),
      ),
    );
    yield* client[WS_METHODS.serverRefreshProviders]({ instanceId: id, omitProviders: true }).pipe(
      Effect.ignore,
    );
  });

  const runSetupCommand = Effect.fn("OnboardingApi.runSetupCommand")(function* (input: {
    readonly cwd: string;
    readonly command: string;
  }) {
    const client = yield* rpc.client;
    const session = {
      threadId: WELCOME_TERMINAL_THREAD_ID,
      terminalId: DEFAULT_TERMINAL_ID,
    };
    yield* client[WS_METHODS.terminalOpen]({ ...session, cwd: input.cwd }).pipe(
      Effect.mapError(
        (cause) => new OnboardingRequestError({ operation: "runSetupCommand", cause }),
      ),
    );
    yield* client[WS_METHODS.terminalWrite]({ ...session, data: input.command }).pipe(
      Effect.mapError(
        (cause) => new OnboardingRequestError({ operation: "runSetupCommand", cause }),
      ),
    );
  });

  const request = <A, E>(
    operation: "install" | "signIn",
    run: (client: Effect.Success<typeof rpc.client>) => Effect.Effect<A, E>,
  ) =>
    Effect.flatMap(rpc.client, (client) =>
      run(client).pipe(
        Effect.mapError((cause) => new OnboardingRequestError({ operation, cause })),
      ),
    );
  const updates = <A, E>(
    operation: "install" | "signIn",
    run: (client: Effect.Success<typeof rpc.client>) => Stream.Stream<A, E>,
  ) =>
    Stream.unwrap(
      Effect.map(rpc.client, (client) =>
        run(client).pipe(
          Stream.mapError((cause) => new OnboardingRequestError({ operation, cause })),
        ),
      ),
    );

  // apps/web's readProviderAuthCallbackMode: a server on this client's machine takes the callback.
  const callbackMode = Effect.gen(function* () {
    const environmentId = yield* rpc.environmentId;
    const entries = Option.getOrElse(
      yield* Stream.runHead(environments.entries),
      (): ReadonlyArray<Environments.EnvironmentEntry> => [],
    );
    const target = entries.find((entry) => entry.environmentId === environmentId);
    return Environments.isLocalEnvironment(target) ? "server" : "client";
  });

  const refreshProviders = Effect.gen(function* () {
    const client = yield* rpc.client;
    yield* client[WS_METHODS.serverRefreshProviders]({ omitProviders: true }).pipe(
      Effect.mapError(
        (cause) => new OnboardingRequestError({ operation: "refreshProviders", cause }),
      ),
      Effect.asVoid,
    );
  });

  const scanProjects = Effect.gen(function* () {
    const client = yield* rpc.client;
    return yield* client[WS_METHODS.agentSessionsScan]({}).pipe(
      Effect.mapError((cause) => new OnboardingRequestError({ operation: "scanProjects", cause })),
    );
  });

  const allowUsageAccess = Effect.gen(function* () {
    const client = yield* rpc.client;
    const fail = (cause: unknown) =>
      new OnboardingRequestError({ operation: "allowUsageAccess", cause });
    const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(Effect.mapError(fail));
    yield* Effect.forEach(
      config.providers.filter(
        (provider) =>
          provider.enabled &&
          isImportSource(provider.driver) &&
          config.settings.providerInstances[provider.instanceId]?.usageAccess === undefined,
      ),
      (provider) =>
        client[WS_METHODS.serverUpdateSettings]({
          ...sparseSettingsReply,
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId: provider.instanceId,
            instance: withProviderUsageAccess(
              config.settings.providerInstances[provider.instanceId],
              provider.driver,
              "allowed",
            ),
          },
        }).pipe(Effect.mapError(fail)),
      { concurrency: "unbounded", discard: true },
    );
  });

  const guestUrl = (path: string, shareId: GuestShareId, extra = "") =>
    `${GUEST_ROUTE_PREFIX}/${path}?${GUEST_SHARE_PARAM}=${encodeURIComponent(shareId)}${extra}`;

  const guestFailure = Effect.fn("OnboardingApi.guestFailure")(function* (
    operation: typeof GuestOperation.Type,
    cause: HttpClientError.HttpClientError,
  ): Effect.fn.Return<never, GuestError> {
    if (cause.response === undefined) {
      return yield* new GuestRequestError({ operation, status: null, cause });
    }
    const status = cause.response.status;
    const body = yield* HttpClientResponse.schemaBodyJson(GuestRouteErrorBody)(cause.response).pipe(
      Effect.option,
    );
    return yield* body._tag === "Some"
      ? new GuestRequestRefusedError({ operation, status, reason: body.value.message })
      : new GuestRequestError({ operation, status, cause });
  });

  const decodeGuestEvent = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.toCodecJson(GuestStreamEvent)),
  );

  const guestStream = (shareId: GuestShareId): Stream.Stream<GuestFrame> => {
    const connect = Stream.unwrap(
      http
        .execute(
          HttpClientRequest.get(
            guestUrl(
              "stream",
              shareId,
              "&compactTurnItems=1&dedupeBodies=1&compactIds=1&textDeltas=1&compactItemBodies=1&pruneOffWindowMessages=1",
            ),
          ),
        )
        .pipe(
          Effect.map((response) =>
            response.stream.pipe(
              Stream.decodeText,
              Stream.splitLines,
              // An event is its `data:` lines up to a blank line.
              Stream.mapAccum(
                () => [] as ReadonlyArray<string>,
                (lines, line): readonly [ReadonlyArray<string>, ReadonlyArray<string>] =>
                  line === ""
                    ? [[], lines.length === 0 ? [] : [lines.join("\n")]]
                    : line.startsWith("data:")
                      ? [[...lines, line.slice(5).replace(/^ /, "")], []]
                      : [lines, []],
              ),
              Stream.map((data) => decodeGuestEvent(data)),
              Stream.filter(Option.isSome),
              Stream.map((event): GuestFrame => ({ _tag: "event", event: event.value })),
            ),
          ),
        ),
    );
    // A refused session is a status the server sends; anything else is the network. As an
    // EventSource, a response that ends cleanly reconnects too, until a refusal or "ended".
    return connect.pipe(
      Stream.catch((error) =>
        error instanceof HttpClientError.HttpClientError && error.response !== undefined
          ? Stream.succeed<GuestFrame>({ _tag: "rejected" })
          : Stream.fail(error),
      ),
      Stream.retry(Schedule.spaced("3 seconds")),
      Stream.repeat(Schedule.spaced("3 seconds")),
      Stream.takeUntil(
        (frame) =>
          frame._tag === "rejected" || (frame._tag === "event" && frame.event.type === "ended"),
      ),
      Stream.catch(() => Stream.succeed<GuestFrame>({ _tag: "rejected" })),
    );
  };

  // The project reads come from the root's shells (`makeShellReads`).
  const api: Omit<OnboardingApi["Service"], "projectAt" | "awaitProject"> = {
    guestSession: Effect.fn("OnboardingApi.guestSession")(function* (shareId: GuestShareId) {
      // Offline, an invite still needs the name form.
      return yield* http.execute(HttpClientRequest.get(guestUrl("session", shareId))).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    }),
    guestRedeem: Effect.fn("OnboardingApi.guestRedeem")(function* (input: {
      readonly credential: string;
      readonly name: string;
    }) {
      const request = yield* HttpClientRequest.post(`${GUEST_ROUTE_PREFIX}/redeem`).pipe(
        HttpClientRequest.schemaBodyJson(GuestRedeemRequest)({
          credential: input.credential,
          name: input.name.trim(),
        }),
        Effect.mapError((cause) => new GuestNameInvalidError({ cause })),
      );
      yield* http
        .execute(request)
        .pipe(Effect.catchTags({ HttpClientError: (error) => guestFailure("redeem", error) }));
    }),
    guestStream,
    guestHistory: Effect.fn("OnboardingApi.guestHistory")(function* (input: {
      readonly shareId: GuestShareId;
      readonly cursor: string;
    }) {
      const response = yield* http
        .execute(
          HttpClientRequest.get(
            `${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(input.shareId)}&cursor=${encodeURIComponent(input.cursor)}&compactIds=1&compactItemBodies=1`,
          ),
        )
        .pipe(Effect.catchTags({ HttpClientError: (error) => guestFailure("history", error) }));
      return yield* HttpClientResponse.schemaBodyJson(OrchestrationV2ThreadHistoryPage)(
        response,
      ).pipe(Effect.mapError((cause) => new GuestHistoryDecodeError({ cause })));
    }),
    guestSend: Effect.fn("OnboardingApi.guestSend")(function* (input: {
      readonly shareId: GuestShareId;
      readonly text: string;
      readonly files: ReadonlyArray<File>;
    }) {
      const form = yield* Effect.sync(() => {
        const data = new FormData();
        data.append("shareId", input.shareId);
        data.append("text", input.text.trim());
        for (const file of input.files) data.append("file", file, file.name);
        return data;
      });
      yield* http
        .execute(
          HttpClientRequest.post(guestUrl("messages", input.shareId)).pipe(
            HttpClientRequest.bodyFormData(form),
          ),
        )
        .pipe(Effect.catchTags({ HttpClientError: (error) => guestFailure("send", error) }));
    }),
    authInfo,
    pair,
    mcpApproval,
    mcpDecision,
    welcome,
    welcomeUpdates,
    refreshProviders,
    scanProjects,
    allowUsageAccess,
    // apps/web's firstRun: the completion is a client setting, so the desktop app keeps it too.
    onboardingCompleted: settings.clientSettings.pipe(
      Stream.runHead,
      Effect.map(Option.exists((client) => client.onboardingCompletedAt != null)),
    ),
    runSetupCommand,
    turnOnProvider: Effect.fn("OnboardingApi.turnOnProvider")(function* (
      instanceId: ProviderInstanceId,
    ) {
      yield* upsertInstance(instanceId, turnedOn);
    }),
    setUpProvider: Effect.fn("OnboardingApi.setUpProvider")(function* (
      instanceId: ProviderInstanceId,
    ) {
      yield* upsertInstance(instanceId, (instance, config) =>
        turnedOn(codexCliOf(config, instanceId) ?? instance),
      );
    }),
    installUpdates: (instanceId) =>
      updates("install", (client) => client[WS_METHODS.providerInstallSubscribe]({ instanceId })),
    startInstall: (instanceId) =>
      request("install", (client) => client[WS_METHODS.providerInstallStart]({ instanceId })),
    cancelInstall: (input) =>
      request("install", (client) => client[WS_METHODS.providerInstallCancel](input)).pipe(
        Effect.asVoid,
      ),
    authUpdates: (instanceId) =>
      updates("signIn", (client) => client[WS_METHODS.providerAuthSubscribe]({ instanceId })),
    startAuth: ({ instanceId, methodId }) =>
      Effect.flatMap(callbackMode, (mode) =>
        request("signIn", (client) =>
          client[WS_METHODS.providerAuthStart]({
            instanceId,
            callbackMode: mode,
            ...(methodId === null ? {} : { methodId }),
          }),
        ),
      ),
    cancelAuth: (input) =>
      request("signIn", (client) => client[WS_METHODS.providerAuthCancel](input)).pipe(
        Effect.asVoid,
      ),
    respondAuth: (input) =>
      request("signIn", (client) => client[WS_METHODS.providerAuthRespond](input)).pipe(
        Effect.asVoid,
      ),
    completeAuth: (input) =>
      request("signIn", (client) => client[WS_METHODS.providerAuthComplete](input)).pipe(
        Effect.asVoid,
      ),
    openSignInPage: (url) => {
      const bridge = desktopBridge;
      if (!/^https?:\/\//i.test(url)) return Effect.succeed(false);
      return bridge === undefined
        ? Effect.sync(() => openInNewTab(url))
        : Effect.promise(() => bridge.openExternal(url).catch(() => false));
    },
    importThreads: Effect.fn("OnboardingApi.importThreads")(function* (input: {
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
    }) {
      const client = yield* rpc.client;
      const result = yield* client[WS_METHODS.agentSessionsImport]({
        projectId: input.projectId,
        expectedWorkspaceRoot: input.workspaceRoot,
      }).pipe(
        Effect.mapError(
          (cause) => new OnboardingRequestError({ operation: "importThreads", cause }),
        ),
      );
      return { importedCount: result.importedCount, skippedCount: result.skippedCount };
    }),
    createProject: Effect.fn("OnboardingApi.createProject")(function* (input: {
      readonly projectId: ProjectId;
      readonly commandId: CommandId;
      readonly title: string;
      readonly workspaceRoot: string;
    }) {
      yield* rpc
        .run(
          Operations.createProject({
            projectId: input.projectId,
            commandId: input.commandId,
            title: input.title,
            workspaceRoot: input.workspaceRoot,
            createWorkspaceRootIfMissing: false,
            defaultModelSelection: null,
          }),
        )
        .pipe(
          Effect.mapError(
            (cause) => new OnboardingRequestError({ operation: "createProject", cause }),
          ),
        );
    }),
    completeOnboarding: Effect.flatMap(DateTime.now, (at) =>
      settings.updateClientSettings({ onboardingCompletedAt: DateTime.formatIso(at) }),
    ),
  };
  return api;
});

/** Reads of the app's shells, which every environment shares. */
const makeShellReads = Effect.map(EnvironmentShells.EnvironmentShells, (shells) => ({
  projectAt: Effect.fn("OnboardingApi.projectAt")(function* (
    environmentId: EnvironmentId,
    path: string,
  ) {
    const state = yield* Stream.runHead(shells.changes(environmentId));
    return Option.flatMap(
      Option.flatMap(state, (current) => current.snapshot),
      (snapshot) => Option.fromNullishOr(findProjectByPath(snapshot.projects, path)?.id),
    );
  }),
  // apps/web's waitForProject.
  awaitProject: Effect.fn("OnboardingApi.awaitProject")(function* (
    environmentId: EnvironmentId,
    projectId: ProjectId,
    timeout: Duration.Input,
  ) {
    const found = yield* shells.changes(environmentId).pipe(
      Stream.filter((state) =>
        Option.exists(state.snapshot, (snapshot) =>
          snapshot.projects.some((project) => project.id === projectId),
        ),
      ),
      Stream.runHead,
      Effect.timeoutOption(timeout),
    );
    return Option.isSome(Option.flatten(found));
  }),
}));

export const layer = Layer.effect(
  OnboardingApi,
  Effect.gen(function* () {
    const api = yield* make;
    return OnboardingApi.of({ ...api, ...(yield* makeShellReads) });
  }),
);

/**
 * Welcome sets up any known computer, as apps/web's WelcomePage takes an `environmentId`: the
 * primary's service is the app root's; another computer's reads its own connection. The
 * onboarding-done flag stays this client's.
 */
export const forEnvironment = Effect.gen(function* () {
  const root = yield* OnboardingApi;
  const settings = yield* SettingsCoreApi.SettingsCoreApi;
  const registry = yield* Environments.Environments;
  const environments = yield* EnvironmentServices.EnvironmentServices;
  return (environmentId: EnvironmentId | null): Effect.Effect<OnboardingApi["Service"]> =>
    environmentId === null
      ? Effect.succeed(root)
      : Effect.flatMap(environments.primaryId, (primaryId) =>
          environmentId === primaryId
            ? Effect.succeed(root)
            : make.pipe(
                Effect.provideService(SettingsCoreApi.SettingsCoreApi, settings),
                Effect.provideService(Environments.Environments, registry),
                Effect.provide(environments.get(environmentId)),
                // The root's shells serve every environment.
                Effect.map((api) =>
                  OnboardingApi.of({
                    ...api,
                    projectAt: root.projectAt,
                    awaitProject: root.awaitProject,
                  }),
                ),
              ),
        );
});
