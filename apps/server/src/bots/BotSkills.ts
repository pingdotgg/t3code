// oxlint-disable-next-line effecttsgo/node-builtin-import -- A synchronous digest names the plugin folder.
import * as NodeCrypto from "node:crypto";

import {
  BotBehaviours,
  BotSkillFile,
  BotSkillName,
  type BotBehavioursSetInput,
  type BotSkillAuthor,
  type BotSkillDecideInput,
  type BotSkillGetInput,
  type BotSkillGetResult,
  type BotSkillProposeInput,
  type BotSkillRemoveInput,
  type BotSkillSaveInput,
  type BotSkillsListInput,
  type BotSkillsListResult,
  type BotSkillSummary,
} from "@t3tools/contracts/botSkills";
import { BotError, type BotErrorReason } from "@t3tools/contracts/bots";
import { BotId, type ScheduledTaskId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { BOT_SKILLS_PLUGIN } from "./toolPolicy.ts";

/** A bot turn's skills: the accepted versions it loads and the plugin folder T3 wrote for them. */
export interface BotTurnSkills {
  readonly pluginDir: string;
  readonly skills: ReadonlyArray<{ readonly name: string; readonly version: number }>;
}

export class BotSkills extends Context.Service<
  BotSkills,
  {
    readonly list: (input: BotSkillsListInput) => Effect.Effect<BotSkillsListResult, BotError>;
    readonly get: (input: BotSkillGetInput) => Effect.Effect<BotSkillGetResult, BotError>;
    /** The owner's version, accepted as it is saved. */
    readonly save: (input: BotSkillSaveInput) => Effect.Effect<BotSkillsListResult, BotError>;
    /** A version from one of the bot's own turns; it waits for the owner. */
    readonly propose: (
      threadId: ThreadId,
      input: BotSkillProposeInput,
    ) => Effect.Effect<{ readonly name: string; readonly version: number }, BotError>;
    readonly accept: (input: BotSkillDecideInput) => Effect.Effect<BotSkillsListResult, BotError>;
    readonly discard: (input: BotSkillDecideInput) => Effect.Effect<BotSkillsListResult, BotError>;
    readonly remove: (input: BotSkillRemoveInput) => Effect.Effect<BotSkillsListResult, BotError>;
    readonly setBehaviours: (
      input: BotBehavioursSetInput,
    ) => Effect.Effect<BotSkillsListResult, BotError>;
    readonly behaviours: (botId: BotId) => Effect.Effect<BotBehaviours, BotError>;
    /**
     * What a bot turn loads: every accepted skill, or a routine's own list when the turn's message
     * came from a scheduled task that names one. Undefined when nothing is accepted.
     */
    readonly forTurn: (input: {
      readonly botId: BotId;
      readonly scheduledTaskId?: ScheduledTaskId | undefined;
    }) => Effect.Effect<BotTurnSkills | undefined, BotError>;
  }
>()("t3/bots/BotSkills") {}

interface VersionRow {
  readonly name: string;
  readonly version: number;
  readonly status: string;
  readonly proposed_by: string;
  readonly description: string;
  readonly body: string;
  readonly files_json: string;
  readonly created_at: string;
  readonly decided_at: string | null;
}

const decodeFiles = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(BotSkillFile)));
const encodeFiles = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Array(BotSkillFile)));
const decodeBehaviours = Schema.decodeUnknownEffect(Schema.fromJsonString(BotBehaviours));
const encodeBehaviours = Schema.encodeUnknownEffect(Schema.fromJsonString(BotBehaviours));
const decodeNames = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(BotSkillName)));

const isBotError = Schema.is(BotError);
const sameBehaviours = Schema.toEquivalence(BotBehaviours);
const encodeDigestPart = Schema.encodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

const fail = (reason: BotErrorReason, message: string, botId?: BotId, cause?: unknown) =>
  new BotError({
    reason,
    message,
    ...(botId === undefined ? {} : { botId }),
    ...(cause === undefined ? {} : { cause }),
  });

const failed = (message: string, botId?: BotId) => (cause: unknown) =>
  fail("failed", message, botId, cause);

/** T3 writes the frontmatter: an author's own keys, such as `allowed-tools`, never reach Claude. */
const skillMarkdown = (name: string, description: string, body: string) =>
  `---\nname: ${name}\ndescription: ${JSON.stringify(description.replaceAll(/\s+/gu, " ").trim())}\n---\n\n${body}\n`;

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const requireBot = Effect.fnUntraced(function* (botId: BotId) {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("Could not read settings.", botId)),
    );
    if (!current.botsEnabled) {
      return yield* fail(
        "disabled-in-settings",
        "Bots are off. Turn them on in Settings → Labs.",
        botId,
      );
    }
    const rows = yield* sql<{ readonly bot_id: string }>`
      SELECT bot_id FROM bot WHERE bot_id = ${botId}
    `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed("Could not read the bot.", botId)));
    if (rows.length === 0) return yield* fail("not-found", "Bot not found.", botId);
  });

  // Rows name the skill and version, never its text. `ref` stays null so every change is kept.
  const audit = (botId: BotId, subject: string, outcome: string) =>
    nowIso.pipe(
      Effect.flatMap(
        (at) => sql`
          INSERT INTO bot_audit (at, bot_id, asker, channel, kind, subject, outcome, ref)
          VALUES (${at}, ${botId}, NULL, NULL, 'admin', ${subject}, ${outcome}, NULL)
        `,
      ),
      Effect.mapError(failed("Could not record the change.", botId)),
    );

  const behaviours: BotSkills["Service"]["behaviours"] = (botId) =>
    sql<{ readonly behaviours_json: string }>`
      SELECT behaviours_json FROM bot_behaviour WHERE bot_id = ${botId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap((rows) => decodeBehaviours(rows[0]?.behaviours_json ?? "{}")),
      Effect.mapError(failed("Could not read the bot's behaviours.", botId)),
    );

  const listUnchecked = Effect.fnUntraced(function* (botId: BotId) {
    const versions = yield* sql<VersionRow>`
      SELECT name, version, status, proposed_by, description, body, files_json, created_at,
        decided_at
      FROM bot_skill_version WHERE bot_id = ${botId} ORDER BY name, version DESC
    `.pipe(NodeSqliteClient.readOnly);
    const pointers = yield* sql<{
      readonly name: string;
      readonly accepted_version: number | null;
    }>`
      SELECT name, accepted_version FROM bot_skill WHERE bot_id = ${botId}
    `.pipe(NodeSqliteClient.readOnly);
    const accepted = new Map(pointers.map((row) => [row.name, row.accepted_version]));
    const byName = new Map<string, Array<VersionRow>>();
    for (const row of versions) byName.set(row.name, [...(byName.get(row.name) ?? []), row]);
    const skills: Array<BotSkillSummary> = [];
    for (const [name, rows] of byName) {
      skills.push({
        name,
        acceptedVersion: accepted.get(name) ?? null,
        versions: yield* Effect.forEach(rows, (row) =>
          decodeFiles(row.files_json).pipe(
            Effect.map((files) => ({
              version: row.version,
              status: row.status as "pending" | "accepted" | "discarded",
              proposedBy: row.proposed_by as BotSkillAuthor,
              description: row.description,
              fileCount: files.length,
              createdAt: row.created_at,
              decidedAt: row.decided_at,
            })),
          ),
        ),
      });
    }
    return { skills, behaviours: yield* behaviours(botId) };
  });

  const listAfter = (botId: BotId) =>
    listUnchecked(botId).pipe(
      Effect.mapError((cause) =>
        isBotError(cause) ? cause : fail("failed", "Could not read skills.", botId, cause),
      ),
    );

  const addVersion = Effect.fnUntraced(function* (
    botId: BotId,
    input: BotSkillProposeInput,
    author: BotSkillAuthor,
  ) {
    const now = yield* nowIso;
    const filesJson = yield* encodeFiles(input.files).pipe(
      Effect.mapError((cause) => fail("invalid", "The skill's files are not valid.", botId, cause)),
    );
    const status = author === "owner" ? "accepted" : "pending";
    const version = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly next: number }>`
            SELECT COALESCE(MAX(version), 0) + 1 AS next FROM bot_skill_version
            WHERE bot_id = ${botId} AND name = ${input.name}
          `;
          const next = rows[0]!.next;
          yield* sql`
            INSERT INTO bot_skill_version (bot_id, name, version, status, proposed_by, description,
              body, files_json, created_at, decided_at)
            VALUES (${botId}, ${input.name}, ${next}, ${status}, ${author}, ${input.description},
              ${input.body}, ${filesJson}, ${now}, ${author === "owner" ? now : null})
          `;
          if (author === "owner") {
            yield* sql`
              INSERT INTO bot_skill (bot_id, name, accepted_version) VALUES (${botId},
                ${input.name}, ${next})
              ON CONFLICT (bot_id, name) DO UPDATE SET accepted_version = excluded.accepted_version
            `;
          }
          return next;
        }),
      )
      .pipe(Effect.mapError(failed("Could not save the skill.", botId)));
    yield* audit(
      botId,
      `skill.${author === "owner" ? "save" : "propose"}:${input.name}@${version}`,
      status,
    );
    return version;
  });

  const list: BotSkills["Service"]["list"] = Effect.fn("BotSkills.list")(function* (input) {
    yield* requireBot(input.botId);
    return yield* listAfter(input.botId);
  });

  const get: BotSkills["Service"]["get"] = Effect.fn("BotSkills.get")(function* (input) {
    yield* requireBot(input.botId);
    const rows = yield* sql<VersionRow>`
      SELECT name, version, status, proposed_by, description, body, files_json, created_at,
        decided_at
      FROM bot_skill_version
      WHERE bot_id = ${input.botId} AND name = ${input.name} AND version = ${input.version}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(failed("Could not read the skill.", input.botId)),
    );
    const row = rows[0];
    if (row === undefined) return yield* fail("not-found", "Skill version not found.", input.botId);
    const files = yield* decodeFiles(row.files_json).pipe(
      Effect.mapError(failed("Could not read the skill.", input.botId)),
    );
    return {
      skill: {
        name: row.name,
        version: row.version,
        status: row.status as "pending" | "accepted" | "discarded",
        proposedBy: row.proposed_by as BotSkillAuthor,
        description: row.description,
        fileCount: files.length,
        createdAt: row.created_at,
        decidedAt: row.decided_at,
        body: row.body,
        files,
      },
    };
  });

  const save: BotSkills["Service"]["save"] = Effect.fn("BotSkills.save")(function* (input) {
    yield* requireBot(input.botId);
    const { botId, ...content } = input;
    yield* addVersion(botId, content, "owner");
    return yield* listAfter(botId);
  });

  const propose: BotSkills["Service"]["propose"] = Effect.fn("BotSkills.propose")(
    function* (threadId, input) {
      const rows = yield* sql<{
        readonly bot_id: string;
        readonly channel: string;
        readonly relationship_to_parent: string | null;
      }>`
        SELECT
          c.bot_id,
          c.channel,
          CASE WHEN json_valid(t.payload_json)
            THEN json_extract(t.payload_json, '$.lineage.relationshipToParent')
          END AS relationship_to_parent
        FROM bot_conversation c
        LEFT JOIN orchestration_v2_projection_threads t ON t.thread_id = c.thread_id
        WHERE c.thread_id = ${threadId}
      `.pipe(NodeSqliteClient.readOnly, Effect.mapError(failed("Could not read the bot thread.")));
      const row = rows[0];
      if (
        row === undefined ||
        row.channel === "delegate" ||
        row.relationship_to_parent === "subagent"
      ) {
        return yield* fail("invalid", "Only a bot's own turn can propose a skill.");
      }
      const botId = BotId.make(row.bot_id);
      yield* requireBot(botId);
      const version = yield* addVersion(botId, input, "bot");
      return { name: input.name, version };
    },
  );

  const decide = Effect.fnUntraced(function* (
    input: BotSkillDecideInput,
    status: "accepted" | "discarded",
  ) {
    yield* requireBot(input.botId);
    const now = yield* nowIso;
    const changed = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const rows = yield* sql<{ readonly version: number }>`
            UPDATE bot_skill_version SET status = ${status}, decided_at = COALESCE(decided_at, ${now})
            WHERE bot_id = ${input.botId} AND name = ${input.name} AND version = ${input.version}
              AND (status = 'pending' OR (status = 'accepted' AND ${status} = 'accepted'))
            RETURNING version
          `;
          if (rows.length === 0 || status === "discarded") return rows.length > 0;
          yield* sql`
            INSERT INTO bot_skill (bot_id, name, accepted_version)
            VALUES (${input.botId}, ${input.name}, ${input.version})
            ON CONFLICT (bot_id, name) DO UPDATE SET accepted_version = excluded.accepted_version
          `;
          return true;
        }),
      )
      .pipe(Effect.mapError(failed("Could not save the decision.", input.botId)));
    if (!changed) {
      return yield* fail("invalid", "That version is not waiting for a decision.", input.botId);
    }
    yield* audit(
      input.botId,
      `skill.${status === "accepted" ? "accept" : "discard"}:${input.name}@${input.version}`,
      status,
    );
    return yield* listAfter(input.botId);
  });

  const accept: BotSkills["Service"]["accept"] = Effect.fn("BotSkills.accept")((input) =>
    decide(input, "accepted"),
  );
  const discard: BotSkills["Service"]["discard"] = Effect.fn("BotSkills.discard")((input) =>
    decide(input, "discarded"),
  );

  const remove: BotSkills["Service"]["remove"] = Effect.fn("BotSkills.remove")(function* (input) {
    yield* requireBot(input.botId);
    yield* sql`
      UPDATE bot_skill SET accepted_version = NULL
      WHERE bot_id = ${input.botId} AND name = ${input.name}
    `.pipe(Effect.mapError(failed("Could not remove the skill.", input.botId)));
    yield* audit(input.botId, `skill.remove:${input.name}`, "removed");
    return yield* listAfter(input.botId);
  });

  const setBehaviours: BotSkills["Service"]["setBehaviours"] = Effect.fn("BotSkills.setBehaviours")(
    function* (input) {
      yield* requireBot(input.botId);
      const previous = yield* behaviours(input.botId);
      const json = yield* encodeBehaviours(input.behaviours).pipe(
        Effect.mapError((cause) =>
          fail("invalid", "The behaviours are not valid.", input.botId, cause),
        ),
      );
      yield* sql`
      INSERT INTO bot_behaviour (bot_id, behaviours_json) VALUES (${input.botId}, ${json})
      ON CONFLICT (bot_id) DO UPDATE SET behaviours_json = excluded.behaviours_json
    `.pipe(Effect.mapError(failed("Could not save the behaviours.", input.botId)));
      for (const key of ["proactive", "intro", "checkIn"] as const) {
        const before = previous[key];
        const after = input.behaviours[key];
        if (before.enabled !== after.enabled) {
          yield* audit(input.botId, `behaviour.${key}`, after.enabled ? "on" : "off");
        } else if (!sameBehaviours({ ...previous, [key]: after }, previous)) {
          yield* audit(input.botId, `behaviour.${key}`, "updated");
        }
      }
      return yield* listAfter(input.botId);
    },
  );

  const routineSkillNames = (taskId: ScheduledTaskId) =>
    sql<{ readonly skills_json: string | null }>`
      SELECT skills_json FROM scheduled_tasks WHERE task_id = ${taskId}
    `.pipe(
      NodeSqliteClient.readOnly,
      Effect.flatMap((rows) => {
        const json = rows[0]?.skills_json ?? null;
        return json === null ? Effect.undefined : decodeNames(json);
      }),
    );

  /**
   * Rewritten from the database on every turn into a folder named for its contents, outside every
   * workspace, so an edit on disk never outlives the turn and a changed set gets a new folder.
   */
  const writePlugin = Effect.fnUntraced(function* (
    rows: ReadonlyArray<VersionRow & { readonly files: ReadonlyArray<BotSkillFile> }>,
  ) {
    const digest = NodeCrypto.createHash("sha256");
    for (const row of rows) {
      digest.update(
        yield* encodeDigestPart([row.name, row.version, row.description, row.body, row.files]),
      );
    }
    const pluginDir = path.join(config.stateDir, "bot-skills", digest.digest("hex").slice(0, 32));
    yield* fs.makeDirectory(path.join(pluginDir, ".claude-plugin"), { recursive: true });
    yield* fs.writeFileString(
      path.join(pluginDir, ".claude-plugin", "plugin.json"),
      `{"name":"${BOT_SKILLS_PLUGIN}","version":"1.0.0"}\n`,
    );
    for (const row of rows) {
      const skillDir = path.join(pluginDir, "skills", row.name);
      yield* fs.makeDirectory(skillDir, { recursive: true });
      yield* fs.writeFileString(
        path.join(skillDir, "SKILL.md"),
        skillMarkdown(row.name, row.description, row.body),
      );
      for (const file of row.files) {
        const target = path.join(skillDir, ...file.path.split("/"));
        yield* fs.makeDirectory(path.dirname(target), { recursive: true });
        yield* fs.writeFileString(target, file.content);
      }
    }
    return pluginDir;
  });

  const forTurn: BotSkills["Service"]["forTurn"] = Effect.fn("BotSkills.forTurn")(
    function* (input) {
      const only =
        input.scheduledTaskId === undefined
          ? undefined
          : yield* routineSkillNames(input.scheduledTaskId);
      const rows = yield* sql<VersionRow>`
        SELECT v.name, v.version, v.status, v.proposed_by, v.description, v.body, v.files_json,
          v.created_at, v.decided_at
        FROM bot_skill s JOIN bot_skill_version v
          ON v.bot_id = s.bot_id AND v.name = s.name AND v.version = s.accepted_version
        WHERE s.bot_id = ${input.botId}
        ORDER BY v.name
      `.pipe(NodeSqliteClient.readOnly);
      const chosen = rows.filter((row) => only === undefined || only.includes(row.name));
      if (chosen.length === 0) return undefined;
      const withFiles = yield* Effect.forEach(chosen, (row) =>
        decodeFiles(row.files_json).pipe(Effect.map((files) => ({ ...row, files }))),
      );
      return {
        pluginDir: yield* writePlugin(withFiles),
        skills: chosen.map((row) => ({ name: row.name, version: row.version })),
      };
    },
    (effect, input) =>
      effect.pipe(
        Effect.mapError((cause) =>
          isBotError(cause)
            ? cause
            : fail("failed", "Could not load the bot's skills.", input.botId, cause),
        ),
      ),
  );

  return BotSkills.of({
    list,
    get,
    save,
    propose,
    accept,
    discard,
    remove,
    setBehaviours,
    behaviours,
    forTurn,
  });
});

export const layer = Layer.effect(BotSkills, make);
