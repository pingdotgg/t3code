import {
  AuthAccessWriteScope,
  ORCHESTRATION_PROTOCOL_VERSION,
  SshBridgeId,
  SshBridgePeerTokenId,
  SshEnvironmentError,
  WS_METHODS,
  WsRpcGroup,
  type SshBridgePeerTokenSummary,
  type SshEnvironmentSummary,
} from "@t3tools/contracts";
import * as NetService from "@t3tools/shared/Net";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Argument from "effect/cli/Argument";
import * as CliError from "effect/cli/CliError";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as RpcClient from "effect/rpc/RpcClient";
import type * as RpcClientError from "effect/rpc/RpcClientError";
import type * as RpcGroup from "effect/rpc/RpcGroup";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Socket from "effect/socket/Socket";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as ServerSshEnvironmentManager from "../ssh/ServerSshEnvironmentManager.ts";
import { authLocationFlags, type CliAuthLocationFlags, resolveCliAuthConfig } from "./config.ts";
import * as RunningServer from "./runningServer.ts";

const runWithSshManager = Effect.fn("ssh.runWithSshManager")(function* <A, E, R>(
  flags: CliAuthLocationFlags,
  run: (
    manager: ServerSshEnvironmentManager.ServerSshEnvironmentManager["Service"],
  ) => Effect.Effect<A, E, R | ServerConfig.ServerConfig | EnvironmentAuth.EnvironmentAuth>,
  options?: { readonly quietLogs?: boolean },
) {
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig(flags, logLevel, options);
  const minimumLogLevel = options?.quietLogs ? "Error" : config.logLevel;
  const layerPersistence = Layer.mergeAll(
    ServerSecretStore.layer,
    SqlitePersistence.layerCliConfig,
  );
  const layerSettings = ServerSettings.layer.pipe(
    Layer.provide(Layer.mergeAll(layerPersistence, ManagedPolicy.layer)),
  );
  const layerEnvironment = ServerEnvironment.layer.pipe(
    Layer.provide(Layer.mergeAll(layerSettings, ServerSecretStore.layer)),
  );
  const layerConfig = ServerConfig.layer(config);
  const layerSshManager = ServerSshEnvironmentManager.layer.pipe(
    Layer.provide(NetService.layer),
    Layer.provide(layerEnvironment),
    Layer.provide(layerPersistence),
  );
  return yield* ServerSshEnvironmentManager.ServerSshEnvironmentManager.pipe(
    Effect.flatMap(run),
    Effect.catchIf(Schema.is(SshEnvironmentError), (error) =>
      Effect.fail(new CliError.UserError({ cause: error, userMessage: error.message })),
    ),
    Effect.provide(
      Layer.mergeAll(layerSshManager, EnvironmentAuth.layerRuntime).pipe(
        Layer.provideMerge(layerConfig),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, minimumLogLevel)),
      ),
    ),
  );
});

type ServerWsRpcClient = RpcClient.RpcClient<
  RpcGroup.Rpcs<typeof WsRpcGroup>,
  RpcClientError.RpcClientError
>;

const callRunningServerRpc = Effect.fn("ssh.callRunningServerRpc")(function* <A, E>(
  client: RunningServer.ServerClient,
  origin: string,
  invoke: (rpc: ServerWsRpcClient) => Effect.Effect<A, E>,
) {
  const { ticket } = yield* client.auth.webSocketTicket({ headers: {} });
  const wsUrl = new URL("/ws", origin);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  wsUrl.searchParams.set("orchestrationProtocol", String(ORCHESTRATION_PROTOCOL_VERSION));
  wsUrl.searchParams.set("wsTicket", Redacted.value(ticket));
  const layerProtocol = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(
      Socket.layerWebSocket(wsUrl.href).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
    ),
    Layer.provide(RpcSerialization.layerJson),
  );
  return yield* RpcClient.make(WsRpcGroup).pipe(
    Effect.flatMap(invoke),
    Effect.provide(layerProtocol),
    Effect.scoped,
  );
});

const mutateSshState = <A, E, E2>(change: {
  readonly viaRpc: (rpc: ServerWsRpcClient) => Effect.Effect<A, E>;
  readonly locally: Effect.Effect<A, E2>;
}) =>
  RunningServer.changeState({
    scopes: [AuthAccessWriteScope],
    viaServer: (client, origin) => callRunningServerRpc(client, origin, change.viaRpc),
    locally: change.locally,
  });

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Emit JSON instead of human-readable output."),
  Flag.withDefault(false),
);

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const formatHostedEnvironments = (items: ReadonlyArray<SshEnvironmentSummary>) =>
  items.length === 0
    ? "No SSH environments configured.\n"
    : `${items
        .map((item) => {
          const target = `${item.target.username ? `${item.target.username}@` : ""}${item.target.hostname}${item.target.port ? `:${item.target.port}` : ""}`;
          return `${item.label} (${item.id})\n  alias: ${item.target.alias} (${target})\n  sharing: ${item.bridgeEnabled ? "enabled" : "disabled"}, status: ${item.status}${item.environmentId ? `, environmentId: ${item.environmentId}` : ""}`;
        })
        .join("\n\n")}\n`;

const formatBridgeTokens = (tokens: ReadonlyArray<SshBridgePeerTokenSummary>) =>
  tokens.length === 0
    ? "No SSH bridge peer tokens.\n"
    : `${tokens
        .map(
          (token) =>
            `${token.id} (${token.bridgeId})\n  label: ${token.label}, created: ${DateTime.formatIso(token.createdAt)}${token.lastUsedAt ? `, last used: ${DateTime.formatIso(token.lastUsedAt)}` : ""}`,
        )
        .join("\n\n")}\n`;

const bridgeIdArgument = Argument.String("bridge-id").pipe(
  Argument.withDescription("The SSH environment id, from `t3 ssh list`."),
  Argument.withSchema(Schema.String.pipe(Schema.decodeTo(Schema.toType(SshBridgeId)))),
);

const sshListCommand = Command.make("list", {
  ...authLocationFlags,
  json: jsonFlag,
}).pipe(
  Command.withDescription("List SSH environments hosted by this server."),
  Command.withHandler((flags) =>
    runWithSshManager(
      flags,
      (manager) =>
        Effect.gen(function* () {
          const items = yield* manager.list;
          yield* Console.log(
            flags.json ? `${yield* encodeJson(items)}\n` : formatHostedEnvironments(items),
          );
        }),
      { quietLogs: flags.json },
    ),
  ),
);

const sshAddCommand = Command.make("add", {
  ...authLocationFlags,
  alias: Argument.String("alias").pipe(Argument.withDescription("Short alias for the SSH host.")),
  hostname: Flag.String("hostname").pipe(
    Flag.withDescription("SSH hostname or IP address (defaults to alias)."),
    Flag.optional,
  ),
  username: Flag.String("username").pipe(Flag.withDescription("SSH username."), Flag.optional),
  port: Flag.Int("port").pipe(Flag.withDescription("SSH port."), Flag.optional),
  label: Flag.String("label").pipe(
    Flag.withDescription("Display label shown in clients."),
    Flag.optional,
  ),
  share: Flag.Boolean("share").pipe(
    Flag.withDescription(
      "Allow other connected clients and peers to reach this host via this server.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("Add an SSH host managed by this server."),
  Command.withHandler((flags) =>
    runWithSshManager(
      flags,
      (manager) =>
        Effect.gen(function* () {
          const created = yield* manager.add({
            target: {
              alias: flags.alias,
              hostname: Option.getOrElse(flags.hostname, () => flags.alias),
              username: Option.getOrNull(flags.username),
              port: Option.getOrNull(flags.port),
            },
            ...(Option.isSome(flags.label) ? { label: flags.label.value } : {}),
            bridgeEnabled: flags.share,
          });
          yield* Console.log(
            flags.json
              ? `${yield* encodeJson(created)}\n`
              : `Added SSH environment ${created.label} (${created.id}), sharing ${created.bridgeEnabled ? "enabled" : "disabled"}.\n`,
          );
        }),
      { quietLogs: flags.json },
    ),
  ),
);

const sshRemoveCommand = Command.make("remove", {
  ...authLocationFlags,
  bridgeId: bridgeIdArgument,
}).pipe(
  Command.withDescription("Remove a hosted SSH environment and revoke its bridge tokens."),
  Command.withHandler((flags) =>
    runWithSshManager(flags, (manager) =>
      Effect.gen(function* () {
        const removed = yield* mutateSshState({
          viaRpc: (rpc) =>
            rpc[WS_METHODS.sshEnvironmentsRemove]({ id: flags.bridgeId }).pipe(
              Effect.map((result) => result.removed),
            ),
          locally: manager.remove(flags.bridgeId),
        });
        yield* Console.log(
          removed
            ? `Removed SSH environment ${flags.bridgeId}.\n`
            : `No SSH environment ${flags.bridgeId}.\n`,
        );
      }),
    ),
  ),
);

const sshShareCommand = Command.make("share", {
  ...authLocationFlags,
  bridgeId: bridgeIdArgument,
  disable: Flag.Boolean("disable").pipe(
    Flag.withDescription("Disable external bridge access to this SSH host."),
    Flag.withDefault(false),
  ),
}).pipe(
  Command.withDescription(
    "Enable or disable external bridge access (`/api/ssh-bridge/<id>`) for a hosted SSH environment.",
  ),
  Command.withHandler((flags) =>
    runWithSshManager(flags, (manager) =>
      Effect.gen(function* () {
        const enabled = !flags.disable;
        const updated = yield* mutateSshState({
          viaRpc: (rpc) =>
            rpc[WS_METHODS.sshEnvironmentsSetBridgeEnabled]({
              id: flags.bridgeId,
              bridgeEnabled: enabled,
            }),
          locally: manager.setBridgeEnabled(flags.bridgeId, enabled),
        });
        yield* Console.log(
          `Bridge sharing ${updated.bridgeEnabled ? "enabled" : "disabled"} for ${updated.label} (${updated.id}).\n`,
        );
      }),
    ),
  ),
);

const bridgeTokenCreateCommand = Command.make("create", {
  ...authLocationFlags,
  bridgeId: bridgeIdArgument,
  label: Flag.String("label").pipe(
    Flag.withDescription("Label for the server or peer that will hold this bridge token."),
    Flag.withDefault("Peer server"),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Issue a revocable bridge peer token for linking another server to a shared SSH environment.",
  ),
  Command.withHandler((flags) =>
    runWithSshManager(
      flags,
      (manager) =>
        Effect.gen(function* () {
          const issued = yield* manager.createBridgePeerToken({
            bridgeId: flags.bridgeId,
            label: flags.label,
          });
          yield* Console.log(
            flags.json
              ? `${yield* encodeJson(issued)}\n`
              : `Bridge peer token (${issued.token.id}) for ${flags.bridgeId}:\n  ${issued.secret}\n`,
          );
        }),
      { quietLogs: flags.json },
    ),
  ),
);

const bridgeTokenListCommand = Command.make("list", {
  ...authLocationFlags,
  bridgeId: Flag.String("bridge-id").pipe(
    Flag.withDescription("Filter tokens to one SSH environment id."),
    Flag.withSchema(Schema.String.pipe(Schema.decodeTo(Schema.toType(SshBridgeId)))),
    Flag.optional,
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription("List active SSH bridge peer tokens."),
  Command.withHandler((flags) =>
    runWithSshManager(
      flags,
      (manager) =>
        Effect.gen(function* () {
          const allTokens = yield* manager.listBridgePeerTokens;
          const filterBridgeId = Option.getOrUndefined(flags.bridgeId);
          const tokens =
            filterBridgeId !== undefined
              ? allTokens.filter((token) => token.bridgeId === filterBridgeId)
              : allTokens;
          yield* Console.log(
            flags.json ? `${yield* encodeJson(tokens)}\n` : formatBridgeTokens(tokens),
          );
        }),
      { quietLogs: flags.json },
    ),
  ),
);

const bridgeTokenRevokeCommand = Command.make("revoke", {
  ...authLocationFlags,
  tokenId: Argument.String("token-id").pipe(
    Argument.withDescription("The bridge peer token id, from `t3 ssh bridge-token list`."),
    Argument.withSchema(Schema.String.pipe(Schema.decodeTo(Schema.toType(SshBridgePeerTokenId)))),
  ),
}).pipe(
  Command.withDescription("Revoke an SSH bridge peer token immediately."),
  Command.withHandler((flags) =>
    runWithSshManager(flags, (manager) =>
      Effect.gen(function* () {
        const revoked = yield* mutateSshState({
          viaRpc: (rpc) =>
            rpc[WS_METHODS.sshEnvironmentsRevokeBridgePeerToken]({ tokenId: flags.tokenId }).pipe(
              Effect.map((result) => result.revoked),
            ),
          locally: manager.revokeBridgePeerToken(flags.tokenId),
        });
        yield* Console.log(
          revoked
            ? `Revoked SSH bridge peer token ${flags.tokenId}.\n`
            : `No active SSH bridge peer token ${flags.tokenId}.\n`,
        );
      }),
    ),
  ),
);

const bridgeTokenCommand = Command.make("bridge-token").pipe(
  Command.withDescription("Manage revocable SSH bridge peer tokens for server-to-server links."),
  Command.withSubcommands([
    bridgeTokenCreateCommand,
    bridgeTokenListCommand,
    bridgeTokenRevokeCommand,
  ]),
);

export const sshCommand = Command.make("ssh").pipe(
  Command.withDescription("Manage server-hosted SSH environments and bridge sharing."),
  Command.withSubcommands([
    sshListCommand,
    sshAddCommand,
    sshRemoveCommand,
    sshShareCommand,
    bridgeTokenCommand,
  ]),
);
