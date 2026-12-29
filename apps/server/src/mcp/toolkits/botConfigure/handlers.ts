import {
  type Bot,
  type BotAsker,
  type BotConfigArea,
  BotUpsertInput,
} from "@t3tools/contracts/bots";
import {
  ClientServerSettingsPatch,
  ServerSettings as ServerSettingsSchema,
  type ServerSettings,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { containsSecretReference } from "@t3tools/contracts/settingsSecretValue";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import { type ProjectId, SecretRef, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import { readSlackBotConfig, SlackBotConfig } from "../../../slack/SlackBots.ts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SchemaAST from "effect/SchemaAST";

import * as BotConfigChanges from "../../../bots/BotConfigChanges.ts";
import * as BotService from "../../../bots/BotService.ts";
import * as BotThreads from "../../../bots/BotThreads.ts";
import { storeBotConnection } from "../../../cli/botConnect.ts";
import * as IssueTrackerConnections from "../../../issue/IssueTrackerConnections.ts";
import * as Keybindings from "../../../keybindings.ts";
import * as McpSignIn from "../../../mcpApps/McpSignIn.ts";
import * as ThreadCommandExecutor from "../../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ProviderAuthService from "../../../provider/ProviderAuthService.ts";
import * as SecretRequests from "../../../secrets/SecretRequests.ts";
import * as Settings from "../../../serverSettings.ts";
import { mapSettingsSecrets } from "../../../settingsSecrets.ts";
import * as SourceControlSignIn from "../../../sourceControl/SourceControlSignIn.ts";
import * as TeamRelay from "../../../teamRelay/TeamRelay.ts";
import { resolveBotPersonalOwnerAccess } from "../../botOrchestrationAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSignInNotices from "../../McpSignInNotices.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { unavailable } from "../../threadAccess.ts";
import { BotConfigureToolkit, KeybindingRule } from "./tools.ts";

/**
 * The access keys and environment pairing open this machine to other devices, and a bot that
 * reads mail or Slack can be prompt-injected. Permissive until Braden decides; set it to `true` to
 * make a bot ask its owner to change them in Settings instead.
 */
export const BOT_ACCESS_KEYS_NEED_OWNER_TAP = false;

/** Settings keys that decide who else may reach this machine. */
const BOT_ACCESS_SETTINGS_KEYS: ReadonlyArray<string> = [
  "requireConnectDeviceApproval",
  "enablePreviewTunnel",
  "teamRelayUrl",
  "teamRelayTruSphereUrl",
  "teamRelayRemoteAccess",
];

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const denied = (message: string) =>
  new OrchestratorMcpFailure({ code: "capability_denied", message });
const failed = (message: string) =>
  new OrchestratorMcpFailure({ code: "orchestration_error", message });

export const SECRET_VALUE_REFUSAL =
  "A secret field takes only `{ secretRef }` from the owner's secret card (`request_secret`), never a value.";
const OWNER_TAP_REFUSAL =
  "Who else may reach this machine is the owner's to change. Ask them to change it in Settings.";

/** The bot changing The Hub for its owner, or none when the caller is not a bot. */
export interface ConfiguringBot {
  readonly bot: BotThreads.BotThreadPolicy;
  readonly asker: BotAsker;
  readonly threadId: ThreadId;
}

/**
 * A bot changes The Hub only as its owner's personal bot, enabled, in its owner's own turn or
 * routine, not as a helper, and only with `configureTruHub`. Callers that aren't bots pass.
 */
export const configuringBot = Effect.fn("BotConfigure.configuringBot")(function* () {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const thread = scope.thread;
  if (thread === undefined) return undefined;
  const bots = yield* Effect.serviceOption(BotThreads.BotThreads);
  if (Option.isNone(bots)) return undefined;
  const policy = yield* bots.value
    .forThread(thread.threadId)
    .pipe(Effect.mapError((error) => failed(error.message)));
  if (policy === undefined) return undefined;
  const access = yield* resolveBotPersonalOwnerAccess(scope);
  if (access.status === "denied") return yield* denied(access.reason);
  if (access.status === "not_bot") return yield* denied("Unable to verify the bot's owner.");
  if (access.bot.toolPolicy.configureTruHub?.enabled !== true) {
    return yield* denied(
      "This bot may not change The Hub. Its owner can allow it in the bot's settings.",
    );
  }
  // Every change a bot makes is logged, so none starts where the log can't be reached.
  if (Option.isNone(yield* Effect.serviceOption(BotConfigChanges.BotConfigChanges))) {
    return yield* failed("The change log is not available.");
  }
  return { bot: access.bot, asker: access.asker, threadId: thread.threadId } as ConfiguringBot;
});

/** Refuses what only the owner's tap may change, while `BOT_ACCESS_KEYS_NEED_OWNER_TAP` is on. */
export const refuseOwnerTapForBot = (who: ConfiguringBot | undefined) =>
  who !== undefined && BOT_ACCESS_KEYS_NEED_OWNER_TAP
    ? Effect.fail(denied(OWNER_TAP_REFUSAL))
    : Effect.void;

/**
 * Who may talk to a bot (`access`) and sharing the owner's gateway (`ownerGateway`) open things to
 * other people, as the access keys do, so a bot's change to them waits for the same owner tap.
 */
export const botUpdateNeedsOwnerTap = (params: Readonly<Record<string, unknown>>): boolean =>
  params["access"] !== undefined || params["ownerGateway"] !== undefined;

const askerRef = (asker: BotAsker) => `${asker.channel}:${asker.id}`;

/** Logs a bot's change and tells its owner; a change by anyone else is theirs already. */
export const recordForBot = Effect.fn("BotConfigure.recordForBot")(function* (
  who: ConfiguringBot | undefined,
  change: {
    readonly area: BotConfigArea;
    readonly summary: string;
    readonly reason?: string | undefined;
    readonly before: unknown;
    readonly after: unknown;
    readonly undo: BotConfigChanges.BotConfigUndo | null;
    readonly notRestored?: ReadonlyArray<string>;
  },
) {
  if (who === undefined) return {};
  const changes = yield* Effect.serviceOption(BotConfigChanges.BotConfigChanges);
  if (Option.isNone(changes)) return yield* failed("The change log is not available.");
  const changeId = yield* changes.value
    .record({
      botId: who.bot.botId,
      botName: who.bot.name,
      threadId: who.threadId,
      asker: askerRef(who.asker),
      area: change.area,
      summary: change.summary,
      ...(change.reason === undefined ? {} : { reason: change.reason }),
      before: change.before,
      after: change.after,
      undo: change.undo,
      ...(change.notRestored === undefined ? {} : { notRestored: change.notRestored }),
    })
    .pipe(Effect.mapError((error) => failed(error.message)));
  return {
    changeId,
    ...(change.notRestored === undefined || change.notRestored.length === 0
      ? {}
      : { notRestoredByUndo: [...change.notRestored] }),
  };
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value);

const SecretRefValue = Schema.Struct({
  secretRef: SecretRef,
  prefix: Schema.optionalKey(Schema.String),
});
const decodeSecretRefValue = Schema.decodeUnknownOption(SecretRefValue);
const isSecretRefShape = (value: Record<string, unknown>) =>
  "secretRef" in value &&
  Object.keys(value).every((key) => key === "secretRef" || key === "prefix");

/**
 * Puts each `{ secretRef, prefix? }` in a patch's place as the value the owner typed into the card.
 * Each ref is good for one save, from the thread that asked for it.
 */
const withSecretRefValues = Effect.fn("BotConfigure.withSecretRefValues")(function* (
  value: unknown,
  projectId: ProjectId | undefined,
  injected: Array<string>,
): Effect.fn.Return<unknown, OrchestratorMcpFailure, SecretRequests.SecretRequests> {
  if (Array.isArray(value)) {
    return yield* Effect.forEach(value, (item) => withSecretRefValues(item, projectId, injected));
  }
  if (!isRecord(value)) return value;
  if (isSecretRefShape(value)) {
    const ref = decodeSecretRefValue(value);
    if (Option.isNone(ref)) return yield* invalid("Not a valid `{ secretRef, prefix? }`.");
    if (projectId === undefined) {
      return yield* invalid("A `secretRef` can only be used from the thread that asked for it.");
    }
    const secret = yield* (yield* SecretRequests.SecretRequests)
      .consume({ ref: ref.value.secretRef, projectId })
      .pipe(Effect.mapError((error) => invalid(error.message)));
    const filled = (ref.value.prefix ?? "") + secret;
    injected.push(filled);
    return filled;
  }
  const entries: Array<readonly [string, unknown]> = [];
  for (const [key, entry] of Object.entries(value)) {
    entries.push([key, yield* withSecretRefValues(entry, projectId, injected)]);
  }
  return Object.fromEntries(entries);
});

/** Every secret a settings value holds in plain text, by slot. */
export function plaintextSecrets(settings: ServerSettings): Map<string, string> {
  const found = new Map<string, string>();
  mapSettingsSecrets(settings, (secret) => {
    if (secret.sensitive && !secret.redacted && secret.value !== "") {
      found.set(secret.secretName, secret.value);
    }
    return { value: secret.value, redacted: secret.redacted };
  });
  const mcp = (scope: string, servers: Readonly<Record<string, unknown>> | undefined) => {
    for (const [name, entry] of Object.entries(servers ?? {})) {
      const transport = isRecord(entry) ? entry["transport"] : undefined;
      if (!isRecord(transport)) continue;
      for (const field of ["env", "headers"]) {
        const variables = transport[field];
        if (!Array.isArray(variables)) continue;
        for (const variable of variables) {
          if (
            isRecord(variable) &&
            variable["sensitive"] === true &&
            variable["valueRedacted"] !== true &&
            typeof variable["value"] === "string" &&
            variable["value"] !== ""
          ) {
            found.set(`${scope}/${name}/${field}/${String(variable["name"])}`, variable["value"]);
          }
        }
      }
      const oauth = transport["oauth"];
      const clientSecret = isRecord(oauth) ? oauth["clientSecret"] : undefined;
      if (
        isRecord(clientSecret) &&
        clientSecret["sensitive"] === true &&
        clientSecret["valueRedacted"] !== true &&
        typeof clientSecret["value"] === "string" &&
        clientSecret["value"] !== ""
      ) {
        found.set(`${scope}/${name}/oauth`, clientSecret["value"]);
      }
    }
  };
  mcp("mcp", settings.mcpServers);
  for (const [projectId, overrides] of Object.entries(settings.projectSettingsOverrides)) {
    mcp(`project/${projectId}`, overrides.mcpServers);
  }
  return found;
}

/**
 * A bot's save may write a secret only from the owner's card: every secret it newly holds in
 * plain text must be one a `secretRef` filled, and every ref must land in a secret slot.
 */
export function secretWriteRefusal(
  before: ServerSettings,
  candidate: ServerSettings,
  injected: ReadonlyArray<string>,
): string | undefined {
  const previous = plaintextSecrets(before);
  const written = [...plaintextSecrets(candidate)]
    .filter(([slot, value]) => previous.get(slot) !== value)
    .map(([, value]) => value);
  if (written.some((value) => !injected.includes(value))) return SECRET_VALUE_REFUSAL;
  if (injected.some((value) => !written.includes(value))) {
    return "A `secretRef` can only fill a secret field.";
  }
  return undefined;
}

const decodeClientPatch = Schema.decodeUnknownEffect(ClientServerSettingsPatch);
const decodeKeybindingRule = Schema.decodeUnknownEffect(KeybindingRule);
const checkedRule = (rule: unknown) =>
  decodeKeybindingRule(rule).pipe(
    Effect.mapError(() => invalid("Not a known command. `t3_keybindings_read` lists them.")),
  );
const encodeSlackConfig = Schema.encodeEffect(Schema.fromJsonString(SlackBotConfig));

/**
 * Checks a bot's patch as the Settings save checks it (the same schema, then the same
 * `updateSettings`), after its `secretRef`s are filled in.
 */
export const prepareSettingsPatch = Effect.fn("BotConfigure.prepareSettingsPatch")(function* (
  raw: Readonly<Record<string, unknown>>,
  input: {
    readonly who: ConfiguringBot | undefined;
    readonly projectId: ProjectId | undefined;
    readonly current: ServerSettings;
  },
) {
  if (input.who !== undefined && containsSecretReference(raw)) {
    return yield* denied(SECRET_VALUE_REFUSAL);
  }
  const injected: Array<string> = [];
  const filled = yield* withSecretRefValues(raw, input.projectId, injected);
  const patch: ServerSettingsPatch = yield* decodeClientPatch(filled).pipe(
    Effect.mapError((error) => invalid(`The patch is not valid: ${error.message}`)),
  );
  if (patch.deviceHosts !== undefined) {
    return yield* invalid("Device hosts are set up in Settings → Devices.");
  }
  if (BOT_ACCESS_SETTINGS_KEYS.some((key) => key in raw)) yield* refuseOwnerTapForBot(input.who);
  if (input.who !== undefined) {
    const refusal = secretWriteRefusal(
      input.current,
      applyServerSettingsPatch(input.current, patch),
      injected,
    );
    if (refusal !== undefined) return yield* denied(refusal);
  }
  return { patch, secretsWritten: injected.length > 0 };
});

/** One line per key: its schema description, else the kind of value it holds. */
function describeKeys(settings: Readonly<Record<string, unknown>>) {
  return Object.fromEntries(
    Object.entries(ServerSettingsSchema.fields).map(([key, field]) => {
      const description = SchemaAST.resolveDescription(field.ast);
      const value = settings[key];
      const kind = Array.isArray(value) ? "list" : value === null ? "null" : typeof value;
      return [key, description ?? kind];
    }),
  );
}

const withThreadLock = Effect.fn("BotConfigure.withThreadLock")(function* <A, E, R>(
  effect: Effect.Effect<A, E, R>,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const executor = yield* ThreadCommandExecutor.ThreadCommandExecutor;
  return yield* scope.thread === undefined
    ? effect
    : executor.withLock(scope.thread.threadId, effect);
});

const botRecordAfter = (bot: Bot) => ({
  name: bot.name,
  instructions: bot.instructions,
  modelSelection: bot.modelSelection,
  runtimeMode: bot.runtimeMode,
  wake: bot.wake,
  toolPolicy: bot.toolPolicy,
  ...(bot.access === undefined ? {} : { access: bot.access }),
});

/** A bot saved back exactly as it is: the undo of an edit. */
const botUpsertOf = (bot: Bot): BotUpsertInput => ({
  id: bot.id,
  name: bot.name,
  kind: bot.kind,
  ...(bot.avatar === undefined ? {} : { avatar: bot.avatar }),
  instructions: bot.instructions,
  modelSelection: bot.modelSelection,
  runtimeMode: bot.runtimeMode,
  projectId: bot.projectId,
  workspaceStrategy: bot.workspaceStrategy,
  toolPolicy: bot.toolPolicy,
  ...(bot.access === undefined ? {} : { access: bot.access }),
  wake: bot.wake,
  enabled: bot.enabled,
});
const encodeBotUpsert = Schema.encodeSync(BotUpsertInput);

const changedKeys = (before: Record<string, unknown>, after: Record<string, unknown>) =>
  Object.keys(after).filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));

export const layer = McpToolAccess.toLayer(BotConfigureToolkit, {
  t3_settings_read: McpToolAccess.reads(({ keys }) =>
    Effect.gen(function* () {
      yield* configuringBot();
      const settings = yield* Settings.ServerSettingsService;
      const current = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
      const view = BotConfigChanges.settingsShown(current);
      const picked =
        keys === undefined
          ? view
          : Object.fromEntries(keys.filter((key) => key in view).map((key) => [key, view[key]]));
      const described = describeKeys(view);
      return {
        settings: picked,
        keys:
          keys === undefined
            ? described
            : Object.fromEntries(Object.keys(picked).map((key) => [key, described[key] ?? ""])),
      };
    }),
  ),
  t3_settings_update: McpToolAccess.writesEnvironment(
    ({ patch: raw, providerInstanceMutation, reason }, check) =>
      withThreadLock(
        Effect.gen(function* () {
          const { caller } = yield* check;
          const who = yield* configuringBot();
          const settings = yield* Settings.ServerSettingsService;
          const before = yield* settings.getSettings.pipe(Effect.mapError(unavailable));
          const { patch, secretsWritten } = yield* prepareSettingsPatch(raw, {
            who,
            projectId: caller?.projectId,
            current: before,
          });
          if (providerInstanceMutation !== undefined && who !== undefined) {
            const candidate = Settings.applyProviderInstanceMutation(
              applyServerSettingsPatch(before, patch),
              providerInstanceMutation,
            );
            const refusal = secretWriteRefusal(
              applyServerSettingsPatch(before, patch),
              candidate,
              [],
            );
            if (refusal !== undefined) return yield* denied(refusal);
          }
          const after = yield* (
            providerInstanceMutation === undefined
              ? settings.updateSettings(patch)
              : settings.updateProviderInstance(providerInstanceMutation, patch)
          ).pipe(Effect.mapError((error) => invalid(error.message)));
          const change = BotConfigChanges.settingsChange(before, after);
          const notRestored = [
            ...change.notRestored,
            ...(secretsWritten ? ["the secret values it saved"] : []),
          ];
          const recorded =
            change.keys.length === 0
              ? {}
              : yield* recordForBot(who, {
                  area: "settings",
                  summary: `settings: ${change.keys.join(", ")}`,
                  reason,
                  before: change.before,
                  after: change.after,
                  undo: change.undo,
                  notRestored,
                });
          return { changed: change.keys, ...recorded };
        }),
      ),
  ),
  t3_connection_start: McpToolAccess.writesEnvironment((params, check) =>
    Effect.gen(function* () {
      const { caller } = yield* check;
      const who = yield* configuringBot();
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const consume = (ref: SecretRef) =>
        caller?.projectId === undefined
          ? Effect.fail(
              invalid("A `secretRef` can only be used from the thread that asked for it."),
            )
          : SecretRequests.SecretRequests.pipe(
              Effect.flatMap((requests) =>
                requests.consume({ ref, projectId: caller.projectId as ProjectId }),
              ),
              Effect.mapError((error) => invalid(error.message)),
            );
      const record = (summary: string, after: unknown) =>
        recordForBot(who, {
          area: "connection",
          summary,
          reason: params.reason,
          before: null,
          after,
          undo: null,
        });
      switch (params.kind) {
        case "mcp": {
          const mcpSignIn = yield* McpSignIn.McpSignIn;
          const listed = yield* mcpSignIn.gatewayServers({}).pipe(Effect.mapError(unavailable));
          const server = listed.servers.find((entry) => entry.name === params.server);
          if (server === undefined) {
            return yield* invalid(
              `There is no MCP server named ${params.server}. Add it with t3_mcp_server_update first.`,
            );
          }
          if (server.signIn === "signed-in" || server.signIn === "no-sign-in") {
            return { status: "done" as const, detail: `${params.server} is ready to use.` };
          }
          if (scope.thread !== undefined) {
            yield* (yield* McpSignInNotices.McpSignInNotices).announce(
              scope.thread.threadId,
              params.server,
              true,
            );
            return {
              status: "needs-owner-click" as const,
              detail: `A Sign in card for ${params.server} is in this thread. Ask the owner to click it.`,
              ...(yield* record(`connections: sign-in to ${params.server} started`, {
                server: params.server,
              })),
            };
          }
          const started = yield* mcpSignIn
            .gatewaySignInStart({ server: params.server })
            .pipe(Effect.mapError((error) => failed(error.detail)));
          return { status: "needs-owner-click" as const, url: started.authorizationUrl };
        }
        case "truSphere": {
          const relay = yield* TeamRelay.TeamRelay;
          const started = yield* relay
            .startTruSphereSignIn({ transport: "loopback" })
            .pipe(Effect.mapError((error) => failed(error.message)));
          return {
            status: "needs-owner-click" as const,
            url: started.url,
            detail: "Open it in a browser on this machine to sign in to Ping and TruSphere.",
            ...(yield* record("connections: TruSphere sign-in started", {})),
          };
        }
        case "github": {
          const input = {
            provider: params.provider ?? SourceControlProviderKind.make("github"),
            host: params.host ?? "github.com",
          };
          const prompt = yield* (yield* SourceControlSignIn.SourceControlSignIn)
            .start(input)
            .pipe(Effect.result);
          if (prompt._tag === "Failure") {
            return { status: "failed" as const, detail: prompt.failure.detail };
          }
          return {
            status: "needs-owner-click" as const,
            url: prompt.success.verificationUri,
            code: prompt.success.userCode,
            detail: `Open the link and enter the code to sign ${input.host} in.`,
            ...(yield* record(`connections: ${input.host} sign-in started`, input)),
          };
        }
        case "issueTracker": {
          const token = yield* consume(params.tokenRef);
          const connection = yield* (yield* IssueTrackerConnections.IssueTrackerConnections)
            .connect({
              tracker: params.tracker,
              token,
              ...(params.fields === undefined ? {} : { fields: params.fields }),
            })
            .pipe(Effect.result);
          if (connection._tag === "Failure") {
            return { status: "failed" as const, detail: connection.failure.message };
          }
          const connected = connection.success.connected && connection.success.account !== null;
          return {
            status: connected ? ("done" as const) : ("failed" as const),
            ...(connection.success.detail === null ? {} : { detail: connection.success.detail }),
            ...(yield* record(`connections: ${params.tracker} connected`, {
              tracker: params.tracker,
              account: connection.success.account,
            })),
          };
        }
        case "provider": {
          const state = yield* (yield* ProviderAuthService.ProviderAuthService)
            .start(
              { instanceId: params.instanceId, callbackMode: "server" },
              `bot-config:${who?.bot.botId ?? "agent"}`,
            )
            .pipe(Effect.result);
          if (state._tag === "Failure") {
            return { status: "failed" as const, detail: state.failure.message };
          }
          const recorded = yield* record(`connections: ${params.instanceId} sign-in started`, {
            instanceId: params.instanceId,
          });
          if (state.success.phase === "succeeded") return { status: "done" as const, ...recorded };
          if (state.success.phase === "failed" || state.success.phase === "cancelled") {
            return {
              status: "failed" as const,
              ...(state.success.message === null ? {} : { detail: state.success.message }),
            };
          }
          return {
            status: "needs-owner-click" as const,
            ...(state.success.authorizationUrl === null
              ? {}
              : { url: state.success.authorizationUrl }),
            detail:
              state.success.authorizationUrl === null
                ? "Finish the sign-in in Settings → Providers."
                : "Open the link to sign in.",
            ...recorded,
          };
        }
        case "slackBot": {
          const listed = yield* (yield* BotService.BotService)
            .list()
            .pipe(Effect.mapError((error) => failed(error.message)));
          const target = listed.bots.find((bot) => bot.id === params.botId);
          if (target === undefined) return yield* invalid("That bot was not found.");
          if (target.kind !== "team")
            return yield* invalid("Only a team bot has its own Slack app.");
          const botToken = yield* consume(params.botTokenRef);
          const appToken = yield* consume(params.appTokenRef);
          // Set by `bot connect slack`; a reconnect here keeps it.
          const trusphereBotId = (yield* readSlackBotConfig(params.botId))?.trusphereBotId;
          const config = yield* encodeSlackConfig({
            botToken,
            appToken,
            ...(params.linkBaseUrl === undefined ? {} : { linkBaseUrl: params.linkBaseUrl }),
            ...(trusphereBotId === undefined ? {} : { trusphereBotId }),
          }).pipe(
            // The schema error would quote the token, so it is not passed on.
            Effect.mapError(() =>
              invalid(
                "Not a valid Slack config: expected a xoxb- bot token and a xapp- app token.",
              ),
            ),
          );
          yield* storeBotConnection("slack", params.botId, config).pipe(
            Effect.mapError((error) => invalid(error.message)),
          );
          return {
            status: "done" as const,
            detail: `${target.name} is connected to Slack. It picks the app up on its next sync.`,
            ...(yield* record(`connections: Slack for ${target.name}`, {
              botId: params.botId,
              botToken: "set",
              appToken: "set",
            })),
          };
        }
      }
    }),
  ),
  t3_connection_status: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      yield* configuringBot();
      const servers = yield* (yield* McpSignIn.McpSignIn)
        .gatewayServers({})
        .pipe(Effect.mapError(unavailable));
      const relay = yield* (yield* TeamRelay.TeamRelay).status.pipe(
        Effect.orElseSucceed(() => ({ state: "unreachable" as const, identity: null })),
      );
      const trackers = yield* (yield* IssueTrackerConnections.IssueTrackerConnections).list.pipe(
        Effect.mapError(unavailable),
      );
      return {
        mcpServers: servers.servers.map((server) => ({ name: server.name, signIn: server.signIn })),
        messaging: {
          state: relay.state,
          account:
            relay.identity === null ? null : (relay.identity.email ?? relay.identity.displayName),
        },
        issueTrackers: [...trackers.trackers, ...(trackers.accounts ?? [])].map((tracker) => ({
          tracker: tracker.tracker,
          connected: tracker.connected,
          account: tracker.account,
        })),
      };
    }),
  ),
  t3_bot_update: McpToolAccess.writesEnvironment((params, check) =>
    Effect.gen(function* () {
      yield* check;
      const who = yield* configuringBot();
      if (botUpdateNeedsOwnerTap(params)) yield* refuseOwnerTapForBot(who);
      if (params.enabled !== undefined) {
        return yield* denied(
          "Only the owner turns a bot on or off, so the kill switch stays theirs.",
        );
      }
      const bots = yield* BotService.BotService;
      const listed = yield* bots.list().pipe(Effect.mapError((error) => failed(error.message)));
      const existing = listed.bots.find((bot) => bot.id === params.botId);
      if (existing === undefined) return yield* invalid("That bot was not found.");
      const input = botUpsertOf(existing);
      const { bot: saved } = yield* bots
        .upsert({
          ...input,
          ...(params.name === undefined ? {} : { name: params.name }),
          ...(params.instructions === undefined ? {} : { instructions: params.instructions }),
          ...(params.modelSelection === undefined ? {} : { modelSelection: params.modelSelection }),
          ...(params.runtimeMode === undefined ? {} : { runtimeMode: params.runtimeMode }),
          ...(params.wake === undefined ? {} : { wake: params.wake }),
          ...(params.access === undefined ? {} : { access: params.access }),
          toolPolicy: {
            ...existing.toolPolicy,
            ...(params.allowTools === undefined ? {} : { allow: [...params.allowTools] }),
            ...(params.denyTools === undefined ? {} : { deny: [...params.denyTools] }),
            ...(params.mcpServers === undefined ? {} : { mcpServers: [...params.mcpServers] }),
            ...(params.ownerGateway === undefined ? {} : { ownerGateway: params.ownerGateway }),
          },
        })
        .pipe(Effect.mapError((error) => invalid(error.message)));
      const was = botRecordAfter(existing);
      const now = botRecordAfter(saved);
      const keys = changedKeys(was, now);
      const recorded =
        keys.length === 0
          ? {}
          : yield* recordForBot(who, {
              area: "bot",
              summary: `${existing.name}: ${keys.join(", ")}`,
              reason: params.reason,
              before: Object.fromEntries(keys.map((key) => [key, was[key as keyof typeof was]])),
              after: Object.fromEntries(keys.map((key) => [key, now[key as keyof typeof now]])),
              undo: { kind: "bot", input: encodeBotUpsert(input) },
            });
      return { botId: saved.id, ...recorded };
    }),
  ),
  t3_keybindings_read: McpToolAccess.reads(() =>
    Effect.gen(function* () {
      yield* configuringBot();
      const snapshot = yield* (yield* Keybindings.Keybindings).getSnapshot.pipe(
        Effect.mapError(unavailable),
      );
      return { keybindings: [...snapshot.keybindings], issues: [...snapshot.issues] };
    }),
  ),
  t3_keybinding_upsert: McpToolAccess.writesEnvironment(
    ({ key, command, when, replace: replaceInput, reason }, check) =>
      Effect.gen(function* () {
        yield* check;
        const who = yield* configuringBot();
        const rule = yield* checkedRule({ key, command, ...(when === undefined ? {} : { when }) });
        const replace = replaceInput === undefined ? undefined : yield* checkedRule(replaceInput);
        yield* (yield* Keybindings.Keybindings)
          .upsertKeybindingRule({ ...rule, ...(replace === undefined ? {} : { replace }) })
          .pipe(Effect.mapError((error) => invalid(error.message)));
        return yield* recordForBot(who, {
          area: "keybinding",
          summary: `keybindings: ${key} → ${command}`,
          reason,
          before: replace ?? null,
          after: rule,
          undo:
            replace === undefined
              ? { kind: "keybinding", remove: rule }
              : { kind: "keybinding", upsert: { ...replace, replace: rule } },
        });
      }),
  ),
  t3_keybinding_remove: McpToolAccess.writesEnvironment(({ key, command, when, reason }, check) =>
    Effect.gen(function* () {
      yield* check;
      const who = yield* configuringBot();
      const rule = yield* checkedRule({ key, command, ...(when === undefined ? {} : { when }) });
      yield* (yield* Keybindings.Keybindings)
        .removeKeybindingRule(rule)
        .pipe(Effect.mapError((error) => invalid(error.message)));
      return yield* recordForBot(who, {
        area: "keybinding",
        summary: `keybindings: removed ${key}`,
        reason,
        before: rule,
        after: null,
        undo: { kind: "keybinding", upsert: rule },
      });
    }),
  ),
});
