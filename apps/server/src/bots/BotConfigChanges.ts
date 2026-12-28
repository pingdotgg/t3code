import {
  BotError,
  type BotConfigArea,
  type BotUndoConfigChangeInput,
  type BotUndoConfigChangeResult,
  BotUpsertInput,
} from "@t3tools/contracts/bots";
import { type BotId, CommandId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import { McpServerConfig, McpServerName } from "@t3tools/contracts/agentTools";
import {
  ServerSettings as ServerSettingsSchema,
  type ServerSettings,
  ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import {
  ServerUpsertKeybindingInput,
  ServerRemoveKeybindingInput,
} from "@t3tools/contracts/server";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as Keybindings from "../keybindings.ts";
import * as McpSignIn from "../mcpApps/McpSignIn.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ServerSettingsService from "../serverSettings.ts";
import { mapSettingsSecrets, SECRET_REDACTED } from "../settingsSecrets.ts";
import * as BotService from "./BotService.ts";

/**
 * How to put back what a change replaced, through the path the change took. Stored as JSON and
 * decoded again before it runs, so a plan from an older build that no longer decodes is refused.
 */
export const BotConfigUndo = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("settings"), patch: Schema.Unknown }),
  Schema.Struct({
    kind: Schema.Literal("mcp-server"),
    name: McpServerName,
    config: Schema.NullOr(Schema.Unknown),
  }),
  Schema.Struct({
    kind: Schema.Literal("keybinding"),
    remove: Schema.optionalKey(Schema.Unknown),
    upsert: Schema.optionalKey(Schema.Unknown),
  }),
  Schema.Struct({ kind: Schema.Literal("bot"), input: Schema.Unknown }),
]);
export type BotConfigUndo = typeof BotConfigUndo.Type;

export interface BotConfigChangeInput {
  readonly botId: BotId;
  readonly botName: string;
  readonly threadId?: ThreadId;
  /** `<channel>:<id>` of the person the turn acted for. */
  readonly asker?: string;
  readonly area: BotConfigArea;
  /** What changed, in a few words for the owner: "MCP servers: added Slack". */
  readonly summary: string;
  readonly reason?: string;
  /** As clients see them: secrets only as set or unset. */
  readonly before: unknown;
  readonly after: unknown;
  /** `null` when this change can't be undone here, such as a sign-in. */
  readonly undo: BotConfigUndo | null;
  /** What Undo cannot put back, such as a secret value the change replaced. */
  readonly notRestored?: ReadonlyArray<string>;
}

export class BotConfigChanges extends Context.Service<
  BotConfigChanges,
  {
    /** Writes the change log and audit row, and tells the owner in the bot's thread. */
    readonly record: (input: BotConfigChangeInput) => Effect.Effect<string, BotError>;
    /**
     * Puts back what one change replaced. `authorize` sees the scopes a settings undo needs, so a
     * client can't restore through Undo what it couldn't save in Settings.
     */
    readonly undo: <E>(
      input: BotUndoConfigChangeInput,
      authorize: (patch: ServerSettingsPatch) => Effect.Effect<void, E>,
    ) => Effect.Effect<BotUndoConfigChangeResult, BotError | E>;
  }
>()("t3/bots/BotConfigChanges") {}

const ENTRY_MERGED_SETTINGS = new Set([
  "mcpServers",
  "usageLimitSources",
  "textGenerators",
  "secretProviders",
  "sourceControlHosts",
  "usagePriceOverrides",
  "usageModelAliases",
  "projectSettingsOverrides",
]);
const PATCH_KEYS = new Set(Object.keys(ServerSettingsPatch.fields));
const encodeSettings = Schema.encodeSync(ServerSettingsSchema);
const decodePatch = Schema.decodeUnknownExit(ServerSettingsPatch);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value);
const same = (left: unknown, right: unknown) =>
  JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

/** Settings as a client sees them, encoded: secrets redacted, values JSON-safe. */
export const settingsView = (settings: ServerSettings): Record<string, unknown> =>
  encodeSettings(
    ServerSettingsService.redactServerSettingsForClient(settings, {
      secretReferences: true,
      httpUsageLimitSources: true,
    }),
  ) as Record<string, unknown>;

const stored = (settings: ServerSettings) => encodeSettings(settings) as Record<string, unknown>;

/** What a save of `patch` over `current` stores: a redacted secret it echoes keeps the stored one. */
const savedOver = (current: ServerSettings, next: ServerSettings) => {
  const secrets = new Map<string, string>();
  mapSettingsSecrets(current, (secret) => {
    secrets.set(secret.secretName, secret.value);
    return secret;
  });
  return mapSettingsSecrets(next, (secret) =>
    secret.redacted
      ? { value: secrets.get(secret.secretName) ?? secret.value, redacted: false }
      : secret,
  );
};

/** Secrets show only as set or unset in the log the owner reads. */
const showSecrets = (value: unknown): unknown =>
  JSON.parse(JSON.stringify(value ?? null), (_key, entry) =>
    entry === SECRET_REDACTED ? "set" : entry,
  );

/** Settings as a bot reads them: a secret shows only as set. */
export const settingsShown = (settings: ServerSettings) =>
  showSecrets(settingsView(settings)) as Record<string, unknown>;

/**
 * The settings keys a save changed, what they were and became as clients see them, and the patch
 * that puts them back: whole values, or for keyed collections only the entries that changed, a
 * new entry removed with `null`. A redacted secret echoes back as the stored one, so a secret the
 * save replaced can't be restored, and the keys the patch can't restore are named.
 */
export function settingsChange(before: ServerSettings, after: ServerSettings) {
  const was = settingsView(before);
  const now = settingsView(after);
  const wasStored = stored(before);
  const nowStored = stored(after);
  // Compared as stored, so a replaced secret counts though both views show it only as set.
  const keys = [...new Set([...Object.keys(wasStored), ...Object.keys(nowStored)])].filter(
    (key) => !same(wasStored[key], nowStored[key]),
  );
  const undo: Record<string, unknown> = {};
  const notRestored: Array<string> = [];
  for (const key of keys) {
    if (!PATCH_KEYS.has(key)) {
      notRestored.push(key);
      continue;
    }
    const previous = was[key];
    const current = now[key];
    if (ENTRY_MERGED_SETTINGS.has(key) && isRecord(previous) && isRecord(current)) {
      undo[key] = Object.fromEntries(
        [...new Set([...Object.keys(previous), ...Object.keys(current)])]
          .filter((entry) => !same(previous[entry], current[entry]))
          .map((entry) => [entry, Object.hasOwn(previous, entry) ? previous[entry] : null]),
      );
    } else {
      undo[key] = previous;
    }
  }
  // Any key whose patch doesn't decode, or doesn't land back where it was, is named, not guessed.
  const patch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(undo)) {
    const decoded = decodePatch({ [key]: value });
    if (decoded._tag === "Failure") {
      notRestored.push(key);
      continue;
    }
    const restored = stored(savedOver(after, applyServerSettingsPatch(after, decoded.value)));
    if (same(restored[key], wasStored[key])) patch[key] = value;
    else notRestored.push(key);
  }
  return {
    keys,
    before: showSecrets(Object.fromEntries(keys.map((key) => [key, was[key]]))),
    after: showSecrets(Object.fromEntries(keys.map((key) => [key, now[key]]))),
    undo: Object.keys(patch).length === 0 ? null : ({ kind: "settings", patch } as const),
    notRestored,
  };
}

interface ChangeRow {
  readonly change_id: string;
  readonly bot_id: string;
  readonly area: string;
  readonly summary: string;
  readonly undo_json: string | null;
  readonly undone_at: string | null;
}

const decodeUndo = Schema.decodeUnknownEffect(Schema.fromJsonString(BotConfigUndo));
const decodeNotRestored = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ notRestored: Schema.Array(Schema.String) })),
);
const decodeSettingsPatch = Schema.decodeUnknownEffect(ServerSettingsPatch);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeBotInput = Schema.decodeUnknownEffect(BotUpsertInput);
const decodeMcpConfig = Schema.decodeUnknownEffect(McpServerConfig);
const decodeUpsertRule = Schema.decodeUnknownEffect(ServerUpsertKeybindingInput);
const decodeRemoveRule = Schema.decodeUnknownEffect(ServerRemoveKeybindingInput);

const failure = (botId: BotId, message: string, cause?: unknown) =>
  new BotError({
    reason: "failed",
    message,
    botId,
    ...(cause === undefined ? {} : { cause }),
  });

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const settings = yield* ServerSettingsService.ServerSettingsService;
  const keybindings = yield* Keybindings.Keybindings;
  const mcpSignIn = yield* McpSignIn.McpSignIn;
  const bots = yield* BotService.BotService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const eventSink = yield* EventSink.EventSinkV2;
  const ids = yield* IdAllocator.IdAllocatorV2;

  /** A notice in the run that made the change, with Undo; none when no run is going. */
  const notify = Effect.fn("BotConfigChanges.notify")(
    function* (input: BotConfigChangeInput, changeId: string) {
      if (input.threadId === undefined) return;
      const threadId = input.threadId;
      const records = yield* projections.getThreadRecords(threadId, ["runs"]);
      const run = records.runs.findLast(
        (candidate) =>
          (candidate.status === "running" || candidate.status === "waiting") &&
          candidate.providerThreadId !== null,
      );
      if (run === undefined) return;
      const now = yield* DateTime.now;
      const commandId = CommandId.make(`command:bot-config-change:${changeId}`);
      const name = input.botName.trim() === "" ? "This bot" : input.botName.trim();
      yield* eventSink.write({
        events: [
          {
            id: yield* ids.allocate.event({ threadId, commandId }),
            type: "turn-item.updated",
            threadId,
            runId: run.id,
            ...(run.rootNodeId === null ? {} : { nodeId: run.rootNodeId }),
            providerInstanceId: run.providerInstanceId,
            occurredAt: now,
            payload: {
              id: ids.derive.runSignalTurnItem({
                runId: run.id,
                signal: `bot-config-change:${changeId}`,
              }),
              threadId,
              runId: run.id,
              nodeId: run.rootNodeId,
              providerThreadId: run.providerThreadId,
              providerTurnId: null,
              nativeItemRef: null,
              parentItemId: null,
              // EventSink allocates the real position.
              ordinal: 0,
              status: "completed",
              title: `${name} changed The Hub`,
              startedAt: now,
              completedAt: now,
              updatedAt: now,
              type: "system_notice",
              message: `${name} changed ${input.summary}.`,
              ...(input.undo === null ? {} : { botConfigChange: { botId: input.botId, changeId } }),
            },
          },
        ],
      });
    },
    (effect) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("bot config change notice failed", { cause }),
        ),
      ),
  );

  const record: BotConfigChanges["Service"]["record"] = Effect.fn("BotConfigChanges.record")(
    function* (input) {
      const changeId = `config:${yield* random.uuidV4()}`;
      const at = DateTime.formatIso(yield* DateTime.now);
      const asJson = (value: unknown) =>
        encodeJson(value).pipe(
          Effect.mapError((cause) => failure(input.botId, "Could not record the change.", cause)),
        );
      const undoJson =
        input.undo === null
          ? null
          : yield* asJson({ ...input.undo, notRestored: input.notRestored ?? [] });
      const beforeJson = yield* asJson(showSecrets(input.before));
      const afterJson = yield* asJson(showSecrets(input.after));
      const channel = input.asker?.split(":")[0] ?? null;
      yield* sql
        .withTransaction(
          Effect.all([
            sql`
              INSERT INTO bot_config_change (change_id, bot_id, at, thread_id, asker, area,
                summary, reason, before_json, after_json, undo_json, undone_at)
              VALUES (${changeId}, ${input.botId}, ${at}, ${input.threadId ?? null},
                ${input.asker ?? null}, ${input.area}, ${input.summary}, ${input.reason ?? null},
                ${beforeJson}, ${afterJson}, ${undoJson}, NULL)
            `,
            sql`
              INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
              VALUES (${at}, ${input.botId}, ${input.asker ?? null}, ${channel}, 'config',
                ${`${input.area}:${input.summary}`.slice(0, 500)}, 'ok', ${changeId})
            `,
          ]),
        )
        .pipe(
          Effect.mapError((cause) => failure(input.botId, "Could not record the change.", cause)),
        );
      yield* notify(input, changeId);
      return changeId;
    },
  );

  const runUndo = Effect.fn("BotConfigChanges.runUndo")(function* <E>(
    botId: BotId,
    plan: BotConfigUndo,
    authorize: (patch: ServerSettingsPatch) => Effect.Effect<void, E>,
  ) {
    const invalid = (cause: unknown) =>
      failure(botId, "This change can no longer be undone.", cause);
    switch (plan.kind) {
      case "settings": {
        const patch = yield* decodeSettingsPatch(plan.patch).pipe(Effect.mapError(invalid));
        yield* authorize(patch);
        yield* settings
          .updateSettings(patch)
          .pipe(
            Effect.mapError((cause) => failure(botId, "Could not restore the settings.", cause)),
          );
        return;
      }
      case "mcp-server": {
        const config =
          plan.config === null
            ? null
            : yield* decodeMcpConfig(plan.config).pipe(Effect.mapError(invalid));
        yield* authorize({ mcpServers: { [plan.name]: config } });
        yield* mcpSignIn
          .saveServer({ threadId: undefined, name: plan.name, config })
          .pipe(Effect.mapError((cause) => failure(botId, "Could not restore the server.", cause)));
        return;
      }
      case "keybinding": {
        yield* authorize({});
        if (plan.remove !== undefined) {
          const rule = yield* decodeRemoveRule(plan.remove).pipe(Effect.mapError(invalid));
          yield* keybindings
            .removeKeybindingRule(rule)
            .pipe(
              Effect.mapError((cause) => failure(botId, "Could not restore the shortcut.", cause)),
            );
        }
        if (plan.upsert !== undefined) {
          const rule = yield* decodeUpsertRule(plan.upsert).pipe(Effect.mapError(invalid));
          yield* keybindings
            .upsertKeybindingRule(rule)
            .pipe(
              Effect.mapError((cause) => failure(botId, "Could not restore the shortcut.", cause)),
            );
        }
        return;
      }
      case "bot": {
        const input = yield* decodeBotInput(plan.input).pipe(Effect.mapError(invalid));
        yield* bots.upsert(input);
        return;
      }
    }
  });

  const undo: BotConfigChanges["Service"]["undo"] = Effect.fn("BotConfigChanges.undo")(
    function* (input, authorize) {
      const botId = input.botId;
      const [row] = yield* sql<ChangeRow>`
        SELECT change_id, bot_id, area, summary, undo_json, undone_at
        FROM bot_config_change WHERE change_id = ${input.changeId} AND bot_id = ${botId}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError((cause) => failure(botId, "Could not read the change.", cause)),
      );
      if (row === undefined) {
        return yield* new BotError({ reason: "not-found", message: "Change not found.", botId });
      }
      if (row.undone_at !== null) {
        return yield* new BotError({
          reason: "invalid",
          message: "This change was already undone.",
          botId,
        });
      }
      if (row.undo_json === null) {
        return yield* new BotError({
          reason: "invalid",
          message: "This change can't be undone here. Change it back in Settings.",
          botId,
        });
      }
      const stored = yield* decodeNotRestored(row.undo_json).pipe(
        Effect.orElseSucceed(() => ({ notRestored: [] as Array<string> })),
      );
      const plan = yield* decodeUndo(row.undo_json).pipe(
        Effect.mapError((cause) => failure(botId, "This change can no longer be undone.", cause)),
      );
      yield* runUndo(botId, plan, authorize);
      const at = DateTime.formatIso(yield* DateTime.now);
      yield* sql
        .withTransaction(
          Effect.all([
            sql`UPDATE bot_config_change SET undone_at = ${at} WHERE change_id = ${row.change_id}`,
            sql`
              INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
              VALUES (${at}, ${botId}, NULL, NULL, 'config',
                ${`undo:${row.area}:${row.summary}`.slice(0, 500)}, 'undone',
                ${`undo:${row.change_id}`})
            `,
          ]),
        )
        .pipe(Effect.mapError((cause) => failure(botId, "Could not record the undo.", cause)));
      return { changeId: row.change_id, notRestored: stored.notRestored };
    },
  );

  return BotConfigChanges.of({ record, undo });
});

export const layer = Layer.effect(BotConfigChanges, make);
