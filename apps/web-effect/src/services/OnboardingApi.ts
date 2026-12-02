import {
  AgentSessionScanResult,
  AgentSessionSource,
  AuthMcpApprovalDecisionRequest,
  AuthMcpApprovalDetails,
  AuthMcpApprovalError,
  AuthMcpApprovalRedirect,
  AuthMcpAuthorizationRequest,
  AuthSessionState,
  DEFAULT_TERMINAL_ID,
  GUEST_HISTORY_ROUTE,
  GUEST_ROUTE_PREFIX,
  GUEST_SHARE_PARAM,
  GuestRedeemRequest,
  GuestStreamEvent,
  OrchestrationV2ThreadHistoryPage,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  WS_METHODS,
  type ProviderAuthState,
  type ProviderInstanceConfig,
  type ServerSettings,
  type AuthMcpApprovalDecision,
  type ServerProvider,
  ThreadId,
  GuestShareId,
  withProviderUsageAccess,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { asText } from "../i18n/messages.ts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpClientError, HttpClientRequest, HttpClientResponse } from "effect/http";

import { storedString } from "../lib/storage.ts";
import type * as Environments from "./Environments.ts";
import * as T3Rpc from "./T3Rpc.ts";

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
}

/** A provider sign-in in progress, as the Welcome page shows it. */
export interface WelcomeSignIn {
  readonly phase: string;
  readonly url: string | null;
  readonly message: string | null;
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
  startSignIn: "Start sign-in failed",
  signInUpdates: "Sign-in updates failed",
  importThreads: "Import threads failed",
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
      "startSignIn",
      "signInUpdates",
      "importThreads",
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

class PairingTokenRejectedError extends Schema.TaggedError<PairingTokenRejectedError>()(
  "PairingTokenRejectedError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return msg("That pairing token is not valid or was already used.");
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
class GuestRequestRefusedError extends Schema.TaggedError<GuestRequestRefusedError>()(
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

class GuestHistoryDecodeError extends Schema.TaggedError<GuestHistoryDecodeError>()(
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
      ? asText(msg`Authentication failed: ${{ error: causeMessage(error.cause) }}`)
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
    readonly setCodexMode: (
      instanceId: ProviderInstanceId,
      mode: "managed" | "existing",
    ) => Effect.Effect<void, OnboardingError>;
    readonly startSignIn: (
      instanceId: ProviderInstanceId,
    ) => Effect.Effect<WelcomeSignIn, OnboardingError>;
    readonly signInUpdates: (
      instanceId: ProviderInstanceId,
    ) => Stream.Stream<WelcomeSignIn, OnboardingError>;
    /** Brings an agent's past sessions for a project into T3 Code as threads. */
    readonly importThreads: (input: {
      readonly projectId: ProjectId;
      readonly workspaceRoot: string;
    }) => Effect.Effect<number, OnboardingError>;
  }
>()("@t3tools/web-effect/services/OnboardingApi") {}

const GuestErrorBody = Schema.Struct({ message: Schema.String });

const UNREACHABLE = msg("Could not reach this environment. Try again.");
const onboardingCompletedAt = storedString(
  "t3code:web-effect:onboarding-completed-at",
  Schema.String,
);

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

const codexModes = (settings: ServerSettings): Readonly<Record<string, "managed" | "existing">> =>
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

  const welcome = Effect.gen(function* () {
    const client = yield* rpc.client;
    const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(
      Effect.mapError((cause) => new OnboardingRequestError({ operation: "welcome", cause })),
    );
    return {
      label: config.environment.label,
      os: config.environment.platform.os,
      providers: config.providers,
      binaryPaths: providerBinaryPaths(config.settings),
      cwd: config.cwd,
      codexModes: codexModes(config.settings),
    };
  });

  const upsertInstance = Effect.fn("OnboardingApi.upsertInstance")(function* (
    instanceId: ProviderInstanceId,
    change: (instance: ProviderInstanceConfig) => ProviderInstanceConfig,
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
      patch: {},
      providerInstanceMutation: {
        operation: "upsert",
        instanceId: id,
        instance: change(current),
      },
    }).pipe(
      Effect.mapError(
        (cause) => new OnboardingRequestError({ operation: "updateProvider", cause }),
      ),
    );
    yield* client[WS_METHODS.serverRefreshProviders]({ instanceId: id }).pipe(Effect.ignore);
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
    yield* client[WS_METHODS.terminalWrite]({ ...session, data: `${input.command}\r` }).pipe(
      Effect.mapError(
        (cause) => new OnboardingRequestError({ operation: "runSetupCommand", cause }),
      ),
    );
  });

  const signInOf = (state: ProviderAuthState): WelcomeSignIn => ({
    phase: state.phase,
    url: state.authorizationUrl,
    message: state.message,
  });

  const refreshProviders = Effect.gen(function* () {
    const client = yield* rpc.client;
    yield* client[WS_METHODS.serverRefreshProviders]({}).pipe(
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
    const body = yield* HttpClientResponse.schemaBodyJson(GuestErrorBody)(cause.response).pipe(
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
      http.execute(HttpClientRequest.get(guestUrl("stream", shareId))).pipe(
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
    // A refused session is a status the server sends; anything else is the network.
    return connect.pipe(
      Stream.catch((error) =>
        error instanceof HttpClientError.HttpClientError && error.response !== undefined
          ? Stream.succeed<GuestFrame>({ _tag: "rejected" })
          : Stream.fail(error),
      ),
      Stream.retry(Schedule.spaced("3 seconds")),
      Stream.catch(() => Stream.succeed<GuestFrame>({ _tag: "rejected" })),
    );
  };

  return {
    guestSession: Effect.fn("OnboardingApi.guestSession")(function* (shareId: GuestShareId) {
      return yield* http.execute(HttpClientRequest.get(guestUrl("session", shareId))).pipe(
        Effect.as(true),
        Effect.catch((error) =>
          Effect.succeed(
            // Offline: the stream says what it finds once the network is back.
            !(error instanceof HttpClientError.HttpClientError && error.response !== undefined),
          ),
        ),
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
            `${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${encodeURIComponent(input.shareId)}&cursor=${encodeURIComponent(input.cursor)}`,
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
    refreshProviders,
    scanProjects,
    allowUsageAccess,
    onboardingCompleted: Effect.map(onboardingCompletedAt.get, Option.isSome),
    runSetupCommand,
    turnOnProvider: Effect.fn("OnboardingApi.turnOnProvider")(function* (
      instanceId: ProviderInstanceId,
    ) {
      yield* upsertInstance(instanceId, turnedOn);
    }),
    setCodexMode: Effect.fn("OnboardingApi.setCodexMode")(function* (
      instanceId: ProviderInstanceId,
      mode: "managed" | "existing",
    ) {
      yield* upsertInstance(instanceId, (instance) => {
        const on = turnedOn(instance);
        const config = isRecord(on.config) ? on.config : {};
        return { ...on, config: { ...config, enabled: true, setupMode: mode } };
      });
    }),
    startSignIn: Effect.fn("OnboardingApi.startSignIn")(function* (instanceId: ProviderInstanceId) {
      const client = yield* rpc.client;
      const state = yield* client[WS_METHODS.providerAuthStart]({
        instanceId: instanceId,
        callbackMode: "server",
      }).pipe(
        Effect.mapError((cause) => new OnboardingRequestError({ operation: "startSignIn", cause })),
      );
      return signInOf(state);
    }),
    signInUpdates: (instanceId: ProviderInstanceId) =>
      Stream.unwrap(
        Effect.map(rpc.client, (client) =>
          client[WS_METHODS.providerAuthSubscribe]({
            instanceId: instanceId,
          }).pipe(
            Stream.map(signInOf),
            Stream.mapError(
              (cause) => new OnboardingRequestError({ operation: "signInUpdates", cause }),
            ),
          ),
        ),
      ),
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
      return result.importedCount;
    }),
    completeOnboarding: Effect.flatMap(DateTime.now, (at) =>
      onboardingCompletedAt.set(DateTime.formatIso(at)),
    ),
  };
});

export const layer = Layer.effect(OnboardingApi, make);

export interface OnboardingMemoryState {
  readonly bootstrapMethods: ReadonlyArray<string>;
  readonly pairingToken: string;
  readonly approval: McpApprovalAnswer<AuthMcpApprovalDetails>;
  readonly welcome: WelcomeEnvironment;
  readonly scan: AgentSessionScanResult;
  readonly guest: {
    readonly credential: string;
    readonly events: ReadonlyArray<GuestStreamEvent>;
  } | null;
}

export const defaultOnboardingMemoryState: OnboardingMemoryState = {
  bootstrapMethods: ["one-time-token"],
  pairingToken: "test-token-123",
  approval: {
    kind: "ok",
    value: {
      clientName: "Claude Code",
      redirectHost: "127.0.0.1:43123",
      environmentHost: "localhost:3773",
      csrfToken: "csrf-memory",
      oneClickAccess: [
        "read-only",
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ],
    },
  },
  welcome: {
    // oxlint-disable-next-line t3code/no-untranslated-copy -- memory fixture: a server-reported machine name
    label: "This Mac",
    os: "darwin",
    providers: [],
    binaryPaths: {},
    cwd: "/Users/memory",
    codexModes: {},
  },
  guest: null,
  scan: Schema.decodeSync(AgentSessionScanResult)({
    candidates: [
      {
        path: "/Users/memory/code/t3code",
        title: "t3code",
        sources: ["claudeAgent"],
        threadCount: 12,
        lastActiveAt: "2026-11-25T10:00:00.000Z",
        alreadyImported: false,
      },
    ],
    scannedAt: "2026-11-26T00:00:00.000Z",
  }),
};

export const makeMemory = (initial: OnboardingMemoryState = defaultOnboardingMemoryState) =>
  Layer.effect(
    OnboardingApi,
    Effect.gen(function* () {
      const completedRef = yield* Ref.make(false);
      const pairedRef = yield* Ref.make(false);
      const guestPaired = yield* Ref.make(false);
      return {
        guestSession: Effect.fn("OnboardingApiMemory.guestSession")(function* () {
          return yield* Ref.get(guestPaired);
        }),
        guestRedeem: Effect.fn("OnboardingApiMemory.guestRedeem")(function* (input: {
          readonly credential: string;
          readonly name: string;
        }) {
          if (initial.guest === null || input.credential !== initial.guest.credential) {
            return yield* new GuestRequestRefusedError({
              operation: "redeem",
              status: 403,
              reason: msg("This link has ended or is not valid."),
            });
          }
          yield* Ref.set(guestPaired, true);
        }),
        guestStream: () =>
          initial.guest === null
            ? Stream.succeed<GuestFrame>({ _tag: "rejected" })
            : Stream.fromIterable(
                initial.guest.events.map((event): GuestFrame => ({ _tag: "event", event })),
              ),
        guestHistory: Effect.fn("OnboardingApiMemory.guestHistory")(function* () {
          return yield* new GuestHistoryDecodeError({});
        }),
        guestSend: Effect.fn("OnboardingApiMemory.guestSend")(function* () {
          yield* Effect.void;
        }),
        authInfo: Effect.map(Ref.get(pairedRef), (authenticated) => ({
          authenticated,
          bootstrapMethods: initial.bootstrapMethods,
        })),
        pair: Effect.fn("OnboardingApiMemory.pair")(function* (credential: string) {
          if (credential.trim() !== initial.pairingToken) {
            return yield* new PairingTokenRejectedError({});
          }
          yield* Ref.set(pairedRef, true);
        }),
        mcpApproval: Effect.fn("OnboardingApiMemory.mcpApproval")(function* (
          _query: Readonly<Record<string, string>>,
        ) {
          return yield* Effect.succeed(initial.approval);
        }),
        mcpDecision: Effect.fn("OnboardingApiMemory.mcpDecision")(function* (
          _query: Readonly<Record<string, string>>,
          decision: AuthMcpApprovalDecision,
        ) {
          return yield* Effect.succeed(
            decision._tag === "deny"
              ? ({
                  kind: "redirect",
                  url: "http://127.0.0.1:43123/callback?error=access_denied",
                } as const)
              : ({ kind: "redirect", url: "http://127.0.0.1:43123/callback?code=memory" } as const),
          );
        }),
        welcome: Effect.succeed(initial.welcome),
        refreshProviders: Effect.void,
        scanProjects: Effect.succeed(initial.scan),
        allowUsageAccess: Effect.void,
        runSetupCommand: Effect.fn("OnboardingApiMemory.runSetupCommand")(function* () {
          yield* Effect.void;
        }),
        turnOnProvider: Effect.fn("OnboardingApiMemory.turnOnProvider")(function* () {
          yield* Effect.void;
        }),
        setCodexMode: Effect.fn("OnboardingApiMemory.setCodexMode")(function* () {
          yield* Effect.void;
        }),
        startSignIn: Effect.fn("OnboardingApiMemory.startSignIn")(function* () {
          return yield* Effect.succeed({
            phase: "waiting",
            url: "https://auth.openai.com/authorize?memory=1",
            message: null,
          });
        }),
        signInUpdates: () => Stream.empty,
        importThreads: Effect.fn("OnboardingApiMemory.importThreads")(function* () {
          return yield* Effect.succeed(12);
        }),
        onboardingCompleted: Ref.get(completedRef),
        completeOnboarding: Ref.set(completedRef, true),
      };
    }),
  );

export const layerMemory = makeMemory();
