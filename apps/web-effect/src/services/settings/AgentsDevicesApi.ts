import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { DevicePlatformAvailability, type SshDeviceHostConfig } from "@t3tools/contracts/device";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type SecretReference } from "@t3tools/contracts/secretReference";
import { mSource } from "gt-i18n";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../ServerConfig.ts";
import * as T3Rpc from "../T3Rpc.ts";
import { agentsErrorText } from "../../domain/settings/AgentsModel.ts";
import {
  AgentsConnectionError,
  makeAgentsServerConfig,
  type AgentsSettingsUnavailableError,
} from "../../domain/settings/AgentsServerConfig.ts";
import type {
  AgentsDeviceHosts,
  AgentsDeviceHostsPatch,
  AgentsEasAccount,
  AgentsSimlockIdentity,
} from "../../domain/settings/AgentsDevicesModel.ts";

const DEVICES_REQUEST_LABELS = {
  saveDeviceHosts: "Device host not saved",
  testSshDeviceHost: "Can't connect",
  checkEasAccount: "Could not check the Expo account",
  checkSimlockIdentity: "Could not check the agent token",
  retryDeviceHost: "Could not retry the host",
} as const;

export class AgentsDevicesRequestError extends Schema.TaggedError<AgentsDevicesRequestError>()(
  "AgentsDevicesRequestError",
  {
    operation: Schema.Literals([
      "saveDeviceHosts",
      "testSshDeviceHost",
      "checkEasAccount",
      "checkSimlockIdentity",
      "retryDeviceHost",
    ]),
    hostId: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const host = this.hostId === undefined ? "" : ` for host ${this.hostId}`;
    return `Device host request '${this.operation}' failed${host}`;
  }
}

export class AgentsClipboardError extends Schema.TaggedError<AgentsClipboardError>()(
  "AgentsClipboardError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Clipboard copy unavailable";
  }
}

type AgentsDevicesError =
  | AgentsDevicesRequestError
  | AgentsConnectionError
  | AgentsSettingsUnavailableError;

/**
 * What the device host editors show for a failed request: `label: detail`, except a connection
 * test, which shows the server's own message ("<target> is unavailable: …") as apps/web does.
 */
export const agentsDevicesRequestErrorText = (error: AgentsDevicesRequestError) =>
  (error.operation === "testSshDeviceHost" ? thrownErrorMessage(error.cause, mSource) : null) ??
  agentsErrorText(DEVICES_REQUEST_LABELS[error.operation])(error.cause);

const secretValue = (value: Redacted.Redacted<string> | SecretReference) =>
  Redacted.isRedacted(value) ? Redacted.value(value) : value;

/** What a connection test found: the same machine, or a reachable host and its platforms. */
export const AgentsSshHostCheck = Schema.Struct({
  kind: Schema.Literals(["local", "ssh"]),
  platforms: Schema.Array(DevicePlatformAvailability),
  hubInstalled: Schema.Boolean,
  detail: Schema.NullOr(Schema.String),
});
export type AgentsSshHostCheck = typeof AgentsSshHostCheck.Type;

/** The device host editors' half of SettingsAgentsApi. */
export interface AgentsDevicesApi {
  readonly deviceHosts: Effect.Effect<
    AgentsDeviceHosts,
    AgentsConnectionError | AgentsSettingsUnavailableError
  >;
  readonly saveDeviceHosts: (
    patch: AgentsDeviceHostsPatch,
  ) => Effect.Effect<void, AgentsDevicesError>;
  /** Resolves with what the host reported; fails with why it could not be reached. */
  readonly testSshDeviceHost: (
    host: SshDeviceHostConfig,
  ) => Effect.Effect<AgentsSshHostCheck, AgentsDevicesRequestError | AgentsConnectionError>;
  readonly checkEasAccount: (input: {
    readonly hostId?: string;
    /** A token typed in the editor, or a secret provider reference picked there. */
    readonly accessToken?: Redacted.Redacted<string> | SecretReference;
  }) => Effect.Effect<AgentsEasAccount, AgentsDevicesRequestError | AgentsConnectionError>;
  readonly checkSimlockIdentity: (input: {
    /** Without one, the gateway this machine's agent-device points at. */
    readonly gatewayUrl?: string;
    readonly hostId?: string;
    readonly agentToken?: Redacted.Redacted<string> | SecretReference;
  }) => Effect.Effect<AgentsSimlockIdentity, AgentsDevicesRequestError | AgentsConnectionError>;
  readonly retryDeviceHost: (
    hostId: string,
  ) => Effect.Effect<void, AgentsDevicesRequestError | AgentsConnectionError>;
  readonly copyText: (text: string) => Effect.Effect<void, AgentsClipboardError>;
}

const copyToClipboard = (text: string): Effect.Effect<void, AgentsClipboardError> =>
  Effect.tryPromise({
    try: () => navigator.clipboard.writeText(text),
    catch: (cause) => new AgentsClipboardError({ cause }),
  });

export const make = Effect.gen(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const serverConfig = makeAgentsServerConfig((yield* ServerConfig.ServerConfig).config);
  const getClient = rpc.client.pipe(
    Effect.mapError((cause) => new AgentsConnectionError({ source: "rpc", cause })),
  );
  const api: AgentsDevicesApi = {
    deviceHosts: Effect.gen(function* () {
      const client = yield* getClient;
      const config = yield* serverConfig.current;
      const state = yield* client[WS_METHODS.deviceList]({}).pipe(Effect.orElseSucceed(() => null));
      return {
        ssh: config.settings.deviceHosts,
        eas: config.settings.easDeviceHosts,
        simlock: config.settings.simlockDeviceHosts,
        supportsEas: state?.supportsEasHosts === true,
        supportsSimlock: state?.supportsSimlockHosts === true,
        supportsHostRetry: state?.supportsHostRetry === true,
        simlockLocked: isManagedSettingPath(config.managedPolicy, "simlockDeviceHosts"),
      };
    }),
    saveDeviceHosts: Effect.fn("SettingsAgentsApi.saveDeviceHosts")(function* (patch) {
      const client = yield* getClient;
      yield* serverConfig.saved(
        client[WS_METHODS.serverUpdateSettings]({ patch }).pipe(
          Effect.mapError(
            (cause) => new AgentsDevicesRequestError({ operation: "saveDeviceHosts", cause }),
          ),
        ),
      );
    }),
    testSshDeviceHost: Effect.fn("SettingsAgentsApi.testSshDeviceHost")(function* (host) {
      const client = yield* getClient;
      const summary = yield* client[WS_METHODS.deviceTestHost](host).pipe(
        Effect.mapError(
          (cause) =>
            new AgentsDevicesRequestError({
              operation: "testSshDeviceHost",
              hostId: host.id,
              cause,
            }),
        ),
      );
      return {
        kind: summary.kind === "local" ? "local" : "ssh",
        platforms: summary.platforms,
        hubInstalled: summary.hubInstalled,
        detail: summary.toolInspectionError ?? null,
      } satisfies AgentsSshHostCheck;
    }),
    checkEasAccount: Effect.fn("SettingsAgentsApi.checkEasAccount")(function* (input) {
      const client = yield* getClient;
      const { accessToken, ...rest } = input;
      return yield* client[WS_METHODS.deviceEasAccount]({
        ...rest,
        ...(accessToken === undefined ? {} : { accessToken: secretValue(accessToken) }),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new AgentsDevicesRequestError({
              operation: "checkEasAccount",
              ...(input.hostId === undefined ? {} : { hostId: input.hostId }),
              cause,
            }),
        ),
      );
    }),
    checkSimlockIdentity: Effect.fn("SettingsAgentsApi.checkSimlockIdentity")(function* (input) {
      const client = yield* getClient;
      const { agentToken, ...rest } = input;
      return yield* client[WS_METHODS.deviceSimlockIdentity]({
        ...rest,
        ...(agentToken === undefined ? {} : { agentToken: secretValue(agentToken) }),
      }).pipe(
        Effect.mapError(
          (cause) =>
            new AgentsDevicesRequestError({
              operation: "checkSimlockIdentity",
              ...(input.hostId === undefined ? {} : { hostId: input.hostId }),
              cause,
            }),
        ),
      );
    }),
    retryDeviceHost: Effect.fn("SettingsAgentsApi.retryDeviceHost")(function* (hostId) {
      const client = yield* getClient;
      yield* client[WS_METHODS.deviceList]({ retryHostId: hostId }).pipe(
        Effect.mapError(
          (cause) => new AgentsDevicesRequestError({ operation: "retryDeviceHost", hostId, cause }),
        ),
      );
    }),
    copyText: copyToClipboard,
  };
  return api;
});
