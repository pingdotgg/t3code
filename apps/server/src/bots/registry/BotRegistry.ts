import {
  AvatarColor,
  AvatarEyes,
  AvatarShape,
  Bot,
  BotId,
  BotNotFoundError,
  BotStillEnabledError,
  BotValidationError,
  isBotProviderDriver,
  DEFAULT_TEXT_GENERATION_MODEL,
  ProviderInstanceId,
  ScheduleId,
  type BotAvatar,
  type BotPatch,
  type BotSchedule,
  type CreateBotInput,
  type LoadedTemplate,
  type TemplateError,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as PubSub from "effect/PubSub";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { ManagedProjectFolders } from "../../project/ManagedProjectFolders.ts";
import { ProviderInstanceRegistry } from "../../provider/ProviderInstanceRegistry.ts";
import { BotDatabase, BotScheduleResults } from "../BotDatabase.ts";
import { isTopicName } from "../bus/TopicBus.ts";
import { parseCredentialRef } from "../credentials/parseCredentialRef.ts";
import { nextBotDueAt, parseBotCron } from "./schedules.ts";

const defaultTopics = ["refresh.activity", "refresh.inbox"];
const defaultModel = {
  instanceId: ProviderInstanceId.make("codex"),
  model: DEFAULT_TEXT_GENERATION_MODEL,
};
const invalid = (message: string) => new BotValidationError({ message });
const avatarCodec = Schema.fromJsonString(Bot.fields.avatar);
const modelCodec = Schema.fromJsonString(Bot.fields.modelSelection);
const credentialsCodec = Schema.fromJsonString(Bot.fields.credentialRefs);
const topicsCodec = Schema.fromJsonString(Bot.fields.allowedTopics);
const schedulesCodec = Schema.fromJsonString(Bot.fields.schedules);
const sourceCodec = Schema.fromJsonString(Bot.fields.source);
const creatorCodec = Schema.fromJsonString(Bot.fields.createdBy);
const decodeAvatar = Schema.decodeSync(avatarCodec);
const encodeAvatar = Schema.encodeSync(avatarCodec);
const encodeModel = Schema.encodeSync(modelCodec);
const encodeCredentials = Schema.encodeSync(credentialsCodec);
const encodeTopics = Schema.encodeSync(topicsCodec);
const encodeSource = Schema.encodeSync(sourceCodec);
const encodeCreator = Schema.encodeSync(creatorCodec);

const decodeRow = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Bot.fields.id,
    name: Bot.fields.name,
    avatar_json: avatarCodec,
    home_project_id: Bot.fields.homeProjectId,
    conversation_thread_id: Bot.fields.conversationThreadId,
    model_selection_json: modelCodec,
    credential_refs_json: credentialsCodec,
    allowed_topics_json: topicsCodec,
    schedules: schedulesCodec,
    source_json: sourceCodec,
    status: Bot.fields.status,
    created_by_json: creatorCodec,
  }),
);
const avatars = AvatarEyes.literals.flatMap((eyes) =>
  AvatarShape.literals.flatMap((shape, index) =>
    AvatarColor.literals.map((_, offset) => ({
      shape,
      eyes,
      color: AvatarColor.literals[(index + offset) % AvatarColor.literals.length]!,
    })),
  ),
);

interface BotRow {
  id: string;
  name: string;
  avatar_json: string;
  home_project_id: string;
  conversation_thread_id: string | null;
  model_selection_json: string;
  credential_refs_json: string;
  allowed_topics_json: string;
  schedules: string;
  source_json: string;
  status: Bot["status"];
  created_by_json: string;
}

export const make = Effect.fn("BotRegistry.make")(function* (templates: {
  readonly load: (templateId: string) => Effect.Effect<LoadedTemplate, TemplateError>;
}) {
  const sql = yield* BotDatabase;
  const scheduleResults = yield* BotScheduleResults;
  const folders = yield* ManagedProjectFolders;
  const providers = yield* ProviderInstanceRegistry;
  const random = yield* SecureRandom.SecureRandom;
  const changes = yield* PubSub.sliding<void>(1);

  const readRows = (id?: BotId) =>
    sql<BotRow>`
    SELECT bots.*, (
      SELECT json_group_array(json_object(
        'id', id, 'cron', cron, 'prompt', prompt, 'enabled', json(iif(enabled, 'true', 'false')),
        'lastResult', json(CASE
          WHEN json_extract(last_result_json, '$.runId') IS NULL THEN last_result_json
          ELSE json_set(last_result_json, '$.status', COALESCE(
            (SELECT status FROM bot_runs WHERE id = json_extract(last_result_json, '$.runId')),
            'running'
          ))
        END)
      ) ORDER BY rowid)
      FROM bot_schedules WHERE bot_id = bots.id
    ) AS schedules
    FROM bots WHERE status <> 'deleted' ${id === undefined ? sql`` : sql`AND id = ${id}`}
    ORDER BY bots.rowid
  `.pipe(Effect.orDie);

  const list = Effect.fn("BotRegistry.list")(function* () {
    const rows = yield* readRows();
    const now = yield* Clock.currentTimeMillis;
    return rows.map((row) => {
      const bot = botFromRow(row);
      return {
        ...bot,
        schedules: bot.schedules.map((schedule) => ({
          ...schedule,
          nextDueAt:
            bot.status === "enabled" && schedule.enabled ? nextBotDueAt(schedule.cron, now) : null,
        })),
      };
    });
  });

  const get = Effect.fn("BotRegistry.get")(function* (id: BotId) {
    const row = (yield* readRows(id))[0];
    if (!row) return yield* new BotNotFoundError({ botId: id });
    return botFromRow(row);
  });

  const validate = Effect.fn("BotRegistry.validate")(function* (patch: BotPatch) {
    if (patch.name !== undefined && !patch.name.trim()) return yield* invalid("Enter a Bot name.");
    if (patch.modelSelection !== undefined) {
      const { instanceId } = patch.modelSelection;
      const driver = (yield* providers.getInstance(instanceId))?.driverKind ?? instanceId;
      if (!isBotProviderDriver(driver)) {
        return yield* invalid("This model is not supported for Bots.");
      }
    }
    if (patch.credentialRefs?.some((ref) => typeof parseCredentialRef(ref) !== "string")) {
      return yield* invalid("Enter credential reference names such as GSC_TOKEN.");
    }
    if (
      patch.allowedTopics?.some(
        (topic) =>
          !isTopicName(topic) || (topic.startsWith("refresh.") && !defaultTopics.includes(topic)),
      )
    )
      return yield* invalid("Enter valid Bot topics.");
    if (
      patch.schedules?.some(
        ({ cron, prompt }) => Result.isFailure(parseBotCron(cron)) || !prompt.trim(),
      )
    ) {
      return yield* invalid("Enter a valid cron expression and prompt for every Schedule.");
    }
  });

  const write = <A, E, R>(operation: Effect.Effect<A, E, R>) =>
    sql.withTransaction(operation).pipe(
      Effect.catchTags({ SqlError: Effect.die }),
      Effect.tap(() => PubSub.publish(changes, undefined)),
      Effect.uninterruptible,
    );

  const insertSchedules = (botId: BotId, schedules: readonly BotSchedule[]) =>
    Effect.forEach(schedules, (schedule) =>
      sql`
        INSERT INTO bot_schedules (id, bot_id, cron, prompt, enabled)
        VALUES (${schedule.id}, ${botId}, ${schedule.cron}, ${schedule.prompt}, ${schedule.enabled ? 1 : 0})
      `.pipe(Effect.orDie),
    );

  const newSchedule = (definition: Pick<BotSchedule, "cron" | "prompt">) =>
    random.uuidV4().pipe(
      Effect.map((id) => ({
        ...definition,
        id: ScheduleId.make(id),
        enabled: false,
      })),
      Effect.orDie,
    );

  const create = Effect.fn("BotRegistry.create")(function* (
    input: CreateBotInput,
    by: Bot["createdBy"],
  ) {
    const from = input.from;
    const template =
      from.kind === "template" ? (yield* templates.load(from.templateId)).manifest : undefined;
    const name = (input.name ?? template?.displayName ?? "").trim();
    const modelSelection = input.modelSelection ?? defaultModel;
    const credentialRefs = input.credentialRefs ?? template?.credentialRefs ?? [];
    const allowedTopics = input.allowedTopics ?? [
      ...new Set([...defaultTopics, ...(template?.allowedTopics ?? [])]),
    ];
    const definitions = input.schedules ?? template?.defaultSchedules ?? [];
    yield* validate({
      name,
      modelSelection,
      credentialRefs,
      allowedTopics,
      schedules: definitions,
    });
    if (from.kind === "manual" && !from.prompt.trim()) return yield* invalid("Enter a Bot prompt.");
    const id = BotId.make(yield* random.uuidV4().pipe(Effect.orDie));
    const { projectId } = yield* folders
      .ensureBotHomeProject(id, name)
      .pipe(Effect.mapError(() => invalid("The Bot home directory could not be created.")));
    const schedules = yield* Effect.forEach(definitions, newSchedule);
    return yield* write(
      Effect.gen(function* () {
        const occupied = new Set(
          (yield* readRows()).map((row) => avatarKey(decodeAvatar(row.avatar_json))),
        );
        const avatar = [template?.defaultAvatar, ...avatars].find(
          (candidate) => candidate !== undefined && !occupied.has(avatarKey(candidate)),
        );
        if (!avatar) return yield* invalid("All Bot avatars are in use.");
        const source =
          from.kind === "template"
            ? ({ kind: "template", templateId: from.templateId } as const)
            : ({ kind: "manual" } as const);
        yield* sql`
        INSERT INTO bots (id, name, avatar_json, home_project_id, model_selection_json,
          credential_refs_json, allowed_topics_json, source_json, manual_prompt, status, created_by_json)
        VALUES (${id}, ${name}, ${encodeAvatar(avatar)}, ${projectId}, ${encodeModel(modelSelection)},
          ${encodeCredentials(credentialRefs)}, ${encodeTopics(allowedTopics)}, ${encodeSource(source)},
          ${from.kind === "manual" ? from.prompt : null}, 'disabled', ${encodeCreator(by)})
      `.pipe(Effect.orDie);
        yield* insertSchedules(id, schedules);
        return yield* get(id).pipe(Effect.orDie);
      }),
    );
  });

  const update = Effect.fn("BotRegistry.update")(function* (id: BotId, patch: BotPatch) {
    yield* validate(patch);
    return yield* write(
      Effect.gen(function* () {
        const bot = yield* get(id);
        yield* sql`
        UPDATE bots SET name = ${patch.name?.trim() ?? bot.name},
          model_selection_json = ${encodeModel(patch.modelSelection ?? bot.modelSelection)},
          credential_refs_json = ${encodeCredentials(patch.credentialRefs ?? bot.credentialRefs)},
          allowed_topics_json = ${encodeTopics(patch.allowedTopics ?? bot.allowedTopics)}
        WHERE id = ${id}
      `.pipe(Effect.orDie);

        if (patch.schedules !== undefined) {
          const unmatched = [...bot.schedules];
          for (const definition of patch.schedules) {
            const index = unmatched.findIndex(
              ({ cron, prompt }) => cron === definition.cron && prompt === definition.prompt,
            );
            if (index >= 0) unmatched.splice(index, 1);
            else yield* insertSchedules(id, [yield* newSchedule(definition)]);
          }
          for (const { id: scheduleId } of unmatched) {
            yield* sql`DELETE FROM bot_schedules WHERE id = ${scheduleId}`.pipe(Effect.orDie);
          }
        }

        return yield* get(id);
      }),
    );
  });

  const setEnabled = Effect.fn("BotRegistry.setEnabled")(function* (id: BotId, enabled: boolean) {
    return yield* write(
      Effect.gen(function* () {
        const bot = yield* get(id);
        const status: Bot["status"] = enabled ? "enabled" : "disabled";
        yield* sql`UPDATE bots SET status = ${status} WHERE id = ${id}`.pipe(Effect.orDie);
        if (!enabled) {
          yield* sql`UPDATE bot_schedules SET next_due_at = NULL WHERE bot_id = ${id}`.pipe(
            Effect.orDie,
          );
        }
        return { ...bot, status };
      }),
    );
  });

  const setScheduleEnabled = Effect.fn("BotRegistry.setScheduleEnabled")(function* (
    botId: BotId,
    scheduleId: ScheduleId,
    enabled: boolean,
  ) {
    const enabledValue = enabled ? 1 : 0;
    return yield* write(
      Effect.gen(function* () {
        const [updated] = yield* sql`
          UPDATE bot_schedules
          SET enabled = ${enabledValue},
              next_due_at = CASE WHEN ${enabledValue} = 1 THEN next_due_at ELSE NULL END
          WHERE bot_id = ${botId} AND id = ${scheduleId}
          RETURNING id
        `.pipe(Effect.orDie);
        const bot = yield* get(botId);
        if (updated === undefined) return yield* invalid("The Schedule was not found on this Bot.");
        return bot;
      }),
    );
  });

  const remove = Effect.fn("BotRegistry.remove")(function* (id: BotId) {
    yield* write(
      Effect.gen(function* () {
        const bot = yield* get(id);
        if (bot.status === "enabled") return yield* new BotStillEnabledError({ botId: id });
        yield* sql`UPDATE bots SET status = 'deleted' WHERE id = ${id}`.pipe(Effect.orDie);
      }),
    );
  });

  const subscribe = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        const subscription = yield* PubSub.subscribe(changes);
        const results = yield* PubSub.subscribe(scheduleResults);
        return Stream.concat(
          Stream.fromEffect(list()),
          Stream.merge(
            Stream.fromSubscription(subscription),
            Stream.fromSubscription(results),
          ).pipe(Stream.mapEffect(list)),
        );
      }),
    );

  return { list, create, update, setEnabled, setScheduleEnabled, remove, subscribe };
});

function botFromRow(row: BotRow): Bot {
  const decoded = decodeRow(row);
  return {
    id: decoded.id,
    name: decoded.name,
    avatar: decoded.avatar_json,
    homeProjectId: decoded.home_project_id,
    conversationThreadId: decoded.conversation_thread_id,
    modelSelection: decoded.model_selection_json,
    credentialRefs: decoded.credential_refs_json,
    allowedTopics: decoded.allowed_topics_json,
    schedules: decoded.schedules,
    source: decoded.source_json,
    status: decoded.status,
    createdBy: decoded.created_by_json,
  };
}

const avatarKey = ({ shape, color, eyes }: BotAvatar) => `${shape}:${color}:${eyes}`;
