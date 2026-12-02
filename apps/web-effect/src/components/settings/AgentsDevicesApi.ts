import { WS_METHODS, type SshDeviceHostConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { agentsErrorText } from "./AgentsModel.ts";
import {
  AgentsConnectionError,
  makeAgentsServerConfig,
  type AgentsSettingsUnavailableError,
} from "./AgentsServerConfig.ts";
import type {
  AgentsDeviceHosts,
  AgentsDeviceHostsPatch,
  AgentsEasAccount,
  AgentsSimlockIdentity,
} from "./AgentsDevicesModel.ts";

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

/** What the device host editors show for a failed request: `label: detail`, as before. */
export const agentsDevicesRequestErrorText = (error: AgentsDevicesRequestError) =>
  agentsErrorText(DEVICES_REQUEST_LABELS[error.operation])(error.cause);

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
  ) => Effect.Effect<
    { readonly hubInstalled: boolean; readonly detail: string | null },
    AgentsDevicesRequestError | AgentsConnectionError
  >;
  readonly checkEasAccount: (input: {
    readonly hostId?: string;
    readonly accessToken?: Redacted.Redacted<string>;
  }) => Effect.Effect<AgentsEasAccount, AgentsDevicesRequestError | AgentsConnectionError>;
  readonly checkSimlockIdentity: (input: {
    readonly gatewayUrl: string;
    readonly hostId?: string;
    readonly agentToken?: Redacted.Redacted<string>;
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
        simlockEnabled: config.settings.simlockDeviceHostsEnabled,
        supportsEas: state?.supportsEasHosts === true,
        supportsSimlock: state?.supportsSimlockHosts === true,
        supportsHostRetry: state?.supportsHostRetry === true,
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
      return { hubInstalled: summary.hubInstalled, detail: summary.toolInspectionError ?? null };
    }),
    checkEasAccount: Effect.fn("SettingsAgentsApi.checkEasAccount")(function* (input) {
      const client = yield* getClient;
      const { accessToken, ...rest } = input;
      return yield* client[WS_METHODS.deviceEasAccount]({
        ...rest,
        ...(accessToken === undefined ? {} : { accessToken: Redacted.value(accessToken) }),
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
        ...(agentToken === undefined ? {} : { agentToken: Redacted.value(agentToken) }),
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

export const makeMemory = Effect.gen(function* () {
  const hostsRef = yield* Ref.make<AgentsDeviceHosts>({
    ssh: [],
    eas: [],
    simlock: [],
    simlockEnabled: true,
    supportsEas: true,
    supportsSimlock: true,
    supportsHostRetry: true,
  });
  const copiedRef = yield* Ref.make<ReadonlyArray<string>>([]);
  const shape: AgentsDevicesApi = {
    deviceHosts: Ref.get(hostsRef),
    saveDeviceHosts: (patch) =>
      Ref.update(hostsRef, (hosts) => ({
        ...hosts,
        ssh: patch.deviceHosts ?? hosts.ssh,
        eas: patch.easDeviceHosts ?? hosts.eas,
        simlock: patch.simlockDeviceHosts ?? hosts.simlock,
      })),
    testSshDeviceHost: (host) =>
      host.target.includes("unreachable")
        ? Effect.fail(
            new AgentsDevicesRequestError({
              operation: "testSshDeviceHost",
              hostId: host.id,
              cause: new Error("ssh: connect to host timed out"),
            }),
          )
        : Effect.succeed({ hubInstalled: true, detail: null }),
    checkEasAccount: () =>
      Effect.succeed({
        signedInAs: "expo-dev",
        credentialSource: "settings",
        apps: [{ id: "app-1", fullName: "@expo-dev/demo" }],
      }),
    checkSimlockIdentity: () => Effect.succeed({ signedInAs: "agent", tokenSource: "entered" }),
    retryDeviceHost: () => Effect.void,
    copyText: (text) => Ref.update(copiedRef, (copied) => [...copied, text]),
  };
  return shape;
});
