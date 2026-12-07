import {
  BotAppAccess,
  BotId,
  BotSectionId,
  BotProfile,
  BotProjectBinding,
  BotSection,
  DEFAULT_BOT_APP_ACCESS,
  ModelSelection,
  normalizeBotAppAccess,
  type BotCreateInput,
  type BotDeleteInput,
  type BotListResult,
  type BotMutationResult,
  type BotProjectBindingsListInput,
  type BotProjectBindingsResult,
  type BotProjectBindingsSetInput,
  type BotSectionCreateInput,
  type BotSectionDeleteInput,
  type BotSectionListResult,
  type BotSectionMutationResult,
  type BotSectionUpdateInput,
  type BotSetPrimaryInput,
  type BotSetRosterPrefsInput,
  type BotUpdateInput,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as SqlError from "effect/sql/SqlError";

import { BOT_WORKSPACE_DIR_MODE } from "../constants.ts";
import { ensureBotRegistrySchema } from "./schema.ts";

export class BotRegistryStorageError extends Schema.TaggedError<BotRegistryStorageError>()(
  "BotRegistryStorageError",
  {
    operation: Schema.String,
    entityId: Schema.NullOr(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Bot registry storage failed during ${this.operation}.`;
  }
}

export class BotNotFoundError extends Schema.TaggedError<BotNotFoundError>()("BotNotFoundError", {
  botId: Schema.String,
}) {
  override get message(): string {
    return "The bot does not exist or has been deleted.";
  }
}

export class BotSectionNotFoundError extends Schema.TaggedError<BotSectionNotFoundError>()(
  "BotSectionNotFoundError",
  { sectionId: Schema.String },
) {
  override get message(): string {
    return "The bot section does not exist.";
  }
}

export class BotPrimaryDeleteError extends Schema.TaggedError<BotPrimaryDeleteError>()(
  "BotPrimaryDeleteError",
  { botId: Schema.String },
) {
  override get message(): string {
    return "The primary bot cannot be deleted while another live bot exists. Promote another bot first; the last live bot may be deleted, leaving no primary until the next bot is created.";
  }
}

export class BotWorkspaceError extends Schema.TaggedError<BotWorkspaceError>()(
  "BotWorkspaceError",
  {
    stage: Schema.Literals(["inspect", "create", "chmod", "not-directory"]),
    workspacePath: Schema.String,
    cause: Schema.NullOr(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Bot workspace is unavailable during ${this.stage}.`;
  }
}

export type BotRegistryError =
  | BotRegistryStorageError
  | BotNotFoundError
  | BotSectionNotFoundError
  | BotPrimaryDeleteError
  | BotWorkspaceError;

export class BotWorkspacesConfig extends Context.Service<
  BotWorkspacesConfig,
  { readonly workspacesRootDir: string }
>()("@t3tools/bot-core/registry/BotRegistryService/BotWorkspacesConfig") {}

export const layerWorkspacesConfig = (workspacesRootDir: string) =>
  Layer.succeed(BotWorkspacesConfig, { workspacesRootDir });

export class BotRegistryService extends Context.Service<
  BotRegistryService,
  {
    readonly listBots: () => Effect.Effect<BotListResult, BotRegistryError>;
    readonly getBot: (botId: BotId) => Effect.Effect<BotProfile, BotRegistryError>;
    readonly createBot: (
      input: BotCreateInput,
    ) => Effect.Effect<BotMutationResult, BotRegistryError>;
    readonly updateBot: (
      input: BotUpdateInput,
    ) => Effect.Effect<BotMutationResult, BotRegistryError>;
    /** Soft-deletes. A primary bot with other live bots must hand off primary first; the last live bot may be deleted and leaves no primary. */
    readonly deleteBot: (
      input: BotDeleteInput,
    ) => Effect.Effect<BotMutationResult, BotRegistryError>;
    readonly setRosterPrefs: (
      input: BotSetRosterPrefsInput,
    ) => Effect.Effect<BotListResult, BotRegistryError>;
    readonly setPrimary: (
      input: BotSetPrimaryInput,
    ) => Effect.Effect<BotMutationResult, BotRegistryError>;
    readonly setUnread: (input: {
      readonly botId: BotId;
      readonly unread: boolean;
    }) => Effect.Effect<BotMutationResult, BotRegistryError>;
    readonly listSections: () => Effect.Effect<BotSectionListResult, BotRegistryError>;
    readonly createSection: (
      input: BotSectionCreateInput,
    ) => Effect.Effect<BotSectionMutationResult, BotRegistryError>;
    readonly updateSection: (
      input: BotSectionUpdateInput,
    ) => Effect.Effect<BotSectionMutationResult, BotRegistryError>;
    readonly deleteSection: (
      input: BotSectionDeleteInput,
    ) => Effect.Effect<BotSectionMutationResult, BotRegistryError>;
    readonly listProjectBindings: (
      input: BotProjectBindingsListInput,
    ) => Effect.Effect<BotProjectBindingsResult, BotRegistryError>;
    readonly setProjectBindings: (
      input: BotProjectBindingsSetInput,
    ) => Effect.Effect<BotProjectBindingsResult, BotRegistryError>;
  }
>()("@t3tools/bot-core/registry/BotRegistryService") {}

interface BotProfileRow {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly avatar_shape: string;
  readonly avatar_cover_color: string;
  readonly avatar_face_color: string;
  readonly model_selection_json: string | null;
  readonly loop_model_selection_json?: string | null;
  readonly coder_model_selection_json?: string | null;
  readonly app_access_json?: string | null;
  readonly workspace_path: string;
  readonly section_id: string | null;
  readonly is_primary: number;
  readonly pinned_at: string | null;
  readonly hidden: number;
  readonly unread: number;
  readonly created_at: string;
  readonly updated_at: string;
  readonly deleted_at: string | null;
}

interface BotSectionRow {
  readonly id: string;
  readonly name: string;
  readonly sort_order: number;
  readonly created_at: string;
}

interface BotProjectBindingRow {
  readonly bot_id: string;
  readonly project_id: string;
  readonly created_at: string;
}

const ModelSelectionJson = Schema.fromJsonString(Schema.NullOr(ModelSelection));
const decodeModelSelectionJson = Schema.decodeUnknownEffect(ModelSelectionJson);
const encodeModelSelectionJson = Schema.encodeEffect(ModelSelectionJson);
const AppAccessJson = Schema.fromJsonString(BotAppAccess);
const decodeAppAccessJson = Schema.decodeUnknownEffect(AppAccessJson);
const encodeAppAccessJson = Schema.encodeEffect(AppAccessJson);
const decodeBotProfile = Schema.decodeUnknownEffect(BotProfile);
const decodeBotSection = Schema.decodeUnknownEffect(BotSection);
const decodeBotProjectBinding = Schema.decodeUnknownEffect(BotProjectBinding);

const mapStorageErrors =
  (operation: string, entityId: string | null) =>
  <A, R>(
    effect: Effect.Effect<A, BotRegistryError | SqlError.SqlError | Schema.SchemaError, R>,
  ): Effect.Effect<A, BotRegistryError, R> =>
    Effect.catchIf(
      effect,
      (cause): cause is SqlError.SqlError | Schema.SchemaError =>
        SqlError.isSqlError(cause) || Schema.isSchemaError(cause),
      (cause) => Effect.fail(new BotRegistryStorageError({ operation, entityId, cause })),
    );

const decodeProfileRow = Effect.fnUntraced(function* (row: BotProfileRow) {
  const modelSelection =
    row.model_selection_json === null
      ? null
      : yield* decodeModelSelectionJson(row.model_selection_json);
  const loopModelSelection =
    row.loop_model_selection_json == null
      ? null
      : yield* decodeModelSelectionJson(row.loop_model_selection_json);
  const coderModelSelection =
    row.coder_model_selection_json == null
      ? null
      : yield* decodeModelSelectionJson(row.coder_model_selection_json);
  const appAccess =
    row.app_access_json == null
      ? DEFAULT_BOT_APP_ACCESS
      : normalizeBotAppAccess(yield* decodeAppAccessJson(row.app_access_json));
  return yield* decodeBotProfile({
    id: row.id,
    name: row.name,
    description: row.description,
    instructions: row.instructions,
    avatar: {
      shape: row.avatar_shape,
      coverColor: row.avatar_cover_color,
      faceColor: row.avatar_face_color,
    },
    modelSelection,
    loopModelSelection,
    coderModelSelection,
    appAccess,
    workspacePath: row.workspace_path,
    sectionId: row.section_id,
    isPrimary: row.is_primary === 1,
    pinnedAt: row.pinned_at,
    hidden: row.hidden === 1,
    unread: row.unread === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  });
});

const decodeSectionRow = Effect.fnUntraced(function* (row: BotSectionRow) {
  return yield* decodeBotSection({
    id: row.id,
    name: row.name,
    sortOrder: row.sort_order,
    createdAt: row.created_at,
  });
});

const decodeProjectBindingRow = Effect.fnUntraced(function* (row: BotProjectBindingRow) {
  return yield* decodeBotProjectBinding({
    botId: row.bot_id,
    projectId: row.project_id,
    createdAt: row.created_at,
  });
});

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* BotWorkspacesConfig;
  const random = yield* SecureRandom.SecureRandom;
  yield* ensureBotRegistrySchema();

  const nowIso = Effect.fnUntraced(function* () {
    return DateTime.formatIso(yield* DateTime.now);
  });

  const nextCreatedAt = Effect.fnUntraced(function* () {
    const now = yield* nowIso();
    const rows = yield* sql<{ readonly created_at: string }>`
      SELECT created_at FROM bot_profiles
      ORDER BY created_at DESC, id DESC
      LIMIT 1
    `;
    const latest = rows[0]?.created_at;
    if (latest !== undefined && latest >= now) {
      return DateTime.formatIso(DateTime.add(DateTime.makeUnsafe(latest), { milliseconds: 1 }));
    }
    return now;
  });

  const requireBotRow = Effect.fnUntraced(function* (botId: BotId, includeDeleted = false) {
    const rows = yield* sql<BotProfileRow>`
      SELECT * FROM bot_profiles
      WHERE id = ${botId} ${includeDeleted ? sql`` : sql`AND deleted_at IS NULL`}
      LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) return yield* new BotNotFoundError({ botId });
    return row;
  });

  const requireBot = Effect.fnUntraced(function* (botId: BotId, includeDeleted = false) {
    return yield* decodeProfileRow(yield* requireBotRow(botId, includeDeleted));
  });

  const requireSection = Effect.fnUntraced(function* (sectionId: BotSectionId) {
    const rows = yield* sql<BotSectionRow>`
      SELECT * FROM bot_sections WHERE id = ${sectionId} LIMIT 1
    `;
    const row = rows[0];
    if (row === undefined) return yield* new BotSectionNotFoundError({ sectionId });
    return yield* decodeSectionRow(row);
  });

  const listBotProfiles = Effect.fnUntraced(function* () {
    const rows = yield* sql<BotProfileRow>`
      SELECT * FROM bot_profiles
      WHERE deleted_at IS NULL
      ORDER BY hidden ASC, pinned_at IS NULL ASC, pinned_at DESC, created_at ASC, id ASC
    `;
    return yield* Effect.forEach(rows, decodeProfileRow);
  });

  const ensureWorkspace = Effect.fnUntraced(function* (workspacePath: string) {
    yield* fileSystem
      .makeDirectory(config.workspacesRootDir, {
        recursive: true,
        mode: BOT_WORKSPACE_DIR_MODE,
      })
      .pipe(
        Effect.mapError(
          (cause) =>
            new BotWorkspaceError({
              stage: "create",
              workspacePath: config.workspacesRootDir,
              cause,
            }),
        ),
      );
    const info = yield* fileSystem.lstat(workspacePath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(null)
            : Effect.fail(new BotWorkspaceError({ stage: "inspect", workspacePath, cause })),
      }),
    );
    if (info !== null && info.type !== "Directory") {
      return yield* new BotWorkspaceError({
        stage: "not-directory",
        workspacePath,
        cause: null,
      });
    }
    if (info === null) {
      yield* fileSystem
        .makeDirectory(workspacePath, { mode: BOT_WORKSPACE_DIR_MODE })
        .pipe(
          Effect.mapError(
            (cause) => new BotWorkspaceError({ stage: "create", workspacePath, cause }),
          ),
        );
    }
    yield* fileSystem
      .chmod(workspacePath, BOT_WORKSPACE_DIR_MODE)
      .pipe(
        Effect.mapError((cause) => new BotWorkspaceError({ stage: "chmod", workspacePath, cause })),
      );
  });

  const encodeModelSelection = Effect.fnUntraced(function* (
    selection: BotProfile["modelSelection"],
  ) {
    return selection === null ? null : yield* encodeModelSelectionJson(selection);
  });

  const listBots: BotRegistryService["Service"]["listBots"] = Effect.fn(
    "BotRegistryService.listBots",
  )(
    function* () {
      return { bots: yield* listBotProfiles() };
    },
    mapStorageErrors("listBots", null),
  );

  const getBot: BotRegistryService["Service"]["getBot"] = Effect.fn("BotRegistryService.getBot")(
    function* (botId: BotId) {
      return yield* requireBot(botId);
    },
    mapStorageErrors("getBot", null),
  );

  const createBot: BotRegistryService["Service"]["createBot"] = Effect.fn(
    "BotRegistryService.createBot",
  )(
    function* (input: BotCreateInput) {
      if (input.sectionId != null) yield* requireSection(input.sectionId);
      const id = BotId.make(yield* random.uuidV4());
      const workspacePath = path.join(config.workspacesRootDir, id);
      yield* ensureWorkspace(workspacePath);
      const modelSelection = input.modelSelection ?? null;
      const modelSelectionJson = yield* encodeModelSelection(modelSelection);
      const loopModelSelection = input.loopModelSelection ?? null;
      const loopModelSelectionJson = yield* encodeModelSelection(loopModelSelection);
      const coderModelSelection = input.coderModelSelection ?? null;
      const coderModelSelectionJson = yield* encodeModelSelection(coderModelSelection);
      const appAccess = normalizeBotAppAccess(input.appAccess);
      const appAccessJson = yield* encodeAppAccessJson(appAccess);
      const bot = yield* sql.withTransaction(
        Effect.gen(function* () {
          const now = yield* nextCreatedAt();
          const liveCounts = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM bot_profiles WHERE deleted_at IS NULL
        `;
          const isPrimary = (liveCounts[0]?.count ?? 0) === 0;
          const next: BotProfile = {
            id,
            name: input.name,
            description: input.description ?? "",
            instructions: input.instructions ?? "",
            avatar: input.avatar ?? { shape: "circle", coverColor: "blue", faceColor: "white" },
            modelSelection,
            loopModelSelection,
            coderModelSelection,
            appAccess,
            workspacePath,
            sectionId: input.sectionId ?? null,
            isPrimary,
            pinnedAt: null,
            hidden: false,
            unread: false,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
          };
          yield* sql`
          INSERT INTO bot_profiles (
            id, name, description, instructions, avatar_shape, avatar_cover_color,
            avatar_face_color, model_selection_json, loop_model_selection_json,
            coder_model_selection_json, app_access_json, workspace_path, section_id,
            is_primary, pinned_at, hidden, unread, created_at, updated_at, deleted_at
          ) VALUES (
            ${next.id}, ${next.name}, ${next.description}, ${next.instructions},
            ${next.avatar.shape}, ${next.avatar.coverColor}, ${next.avatar.faceColor},
            ${modelSelectionJson}, ${loopModelSelectionJson}, ${coderModelSelectionJson},
            ${appAccessJson}, ${next.workspacePath}, ${next.sectionId},
            ${next.isPrimary ? 1 : 0}, ${next.pinnedAt}, ${next.hidden ? 1 : 0},
            ${next.unread ? 1 : 0}, ${next.createdAt}, ${next.updatedAt}, ${next.deletedAt}
          )
        `;
          return next;
        }),
      );
      return { bot };
    },
    mapStorageErrors("createBot", null),
  );

  const updateBot: BotRegistryService["Service"]["updateBot"] = Effect.fn(
    "BotRegistryService.updateBot",
  )(
    function* (input: BotUpdateInput) {
      if (input.sectionId != null) yield* requireSection(input.sectionId);
      const bot = yield* sql.withTransaction(
        Effect.gen(function* () {
          const existing = yield* requireBot(input.botId);
          const now = yield* nowIso();
          const modelSelection =
            input.modelSelection === undefined ? existing.modelSelection : input.modelSelection;
          const modelSelectionJson = yield* encodeModelSelection(modelSelection);
          const loopModelSelection =
            input.loopModelSelection === undefined
              ? (existing.loopModelSelection ?? null)
              : input.loopModelSelection;
          const loopModelSelectionJson = yield* encodeModelSelection(loopModelSelection);
          const coderModelSelection =
            input.coderModelSelection === undefined
              ? (existing.coderModelSelection ?? null)
              : input.coderModelSelection;
          const coderModelSelectionJson = yield* encodeModelSelection(coderModelSelection);
          const appAccess =
            input.appAccess === undefined
              ? normalizeBotAppAccess(existing.appAccess)
              : normalizeBotAppAccess(input.appAccess);
          const appAccessJson = yield* encodeAppAccessJson(appAccess);
          const next: BotProfile = {
            ...existing,
            name: input.name ?? existing.name,
            description: input.description ?? existing.description,
            instructions: input.instructions ?? existing.instructions,
            avatar: input.avatar ?? existing.avatar,
            modelSelection,
            loopModelSelection,
            coderModelSelection,
            appAccess,
            sectionId: input.sectionId === undefined ? existing.sectionId : input.sectionId,
            updatedAt: now,
          };
          yield* sql`
          UPDATE bot_profiles SET
            name = ${next.name},
            description = ${next.description},
            instructions = ${next.instructions},
            avatar_shape = ${next.avatar.shape},
            avatar_cover_color = ${next.avatar.coverColor},
            avatar_face_color = ${next.avatar.faceColor},
            model_selection_json = ${modelSelectionJson},
            loop_model_selection_json = ${loopModelSelectionJson},
            coder_model_selection_json = ${coderModelSelectionJson},
            app_access_json = ${appAccessJson},
            section_id = ${next.sectionId},
            updated_at = ${next.updatedAt}
          WHERE id = ${next.id} AND deleted_at IS NULL
        `;
          return next;
        }),
      );
      return { bot };
    },
    (effect, input) => effect.pipe(mapStorageErrors("updateBot", input.botId)),
  );

  const deleteBot: BotRegistryService["Service"]["deleteBot"] = Effect.fn(
    "BotRegistryService.deleteBot",
  )(
    function* (input: BotDeleteInput) {
      const bot = yield* sql.withTransaction(
        Effect.gen(function* () {
          const existing = yield* requireBot(input.botId);
          if (existing.isPrimary) {
            const others = yield* sql<{ readonly count: number }>`
            SELECT COUNT(*) AS count FROM bot_profiles
            WHERE deleted_at IS NULL AND id <> ${input.botId}
          `;
            if ((others[0]?.count ?? 0) > 0) {
              return yield* new BotPrimaryDeleteError({ botId: input.botId });
            }
          }
          const now = yield* nowIso();
          const next: BotProfile = {
            ...existing,
            isPrimary: false,
            pinnedAt: null,
            unread: false,
            updatedAt: now,
            deletedAt: now,
          };
          yield* sql`
          UPDATE bot_profiles SET
            is_primary = 0,
            pinned_at = NULL,
            unread = 0,
            updated_at = ${next.updatedAt},
            deleted_at = ${next.deletedAt}
          WHERE id = ${input.botId}
        `;
          yield* sql`DELETE FROM bot_project_bindings WHERE bot_id = ${input.botId}`;
          return next;
        }),
      );
      return { bot };
    },
    (effect, input) => effect.pipe(mapStorageErrors("deleteBot", input.botId)),
  );

  const setRosterPrefs: BotRegistryService["Service"]["setRosterPrefs"] = Effect.fn(
    "BotRegistryService.setRosterPrefs",
  )(
    function* (input: BotSetRosterPrefsInput) {
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const now = yield* nowIso();
          yield* Effect.forEach(input.prefs, (pref) =>
            Effect.gen(function* () {
              const existing = yield* requireBot(pref.botId);
              const pinnedAt =
                pref.pinned === undefined ? existing.pinnedAt : pref.pinned ? now : null;
              const hidden = pref.hidden ?? existing.hidden;
              yield* sql`
              UPDATE bot_profiles SET
                pinned_at = ${pinnedAt},
                hidden = ${hidden ? 1 : 0},
                updated_at = ${now}
              WHERE id = ${pref.botId} AND deleted_at IS NULL
            `;
            }),
          );
        }),
      );
      return { bots: yield* listBotProfiles() };
    },
    mapStorageErrors("setRosterPrefs", null),
  );

  const setPrimary: BotRegistryService["Service"]["setPrimary"] = Effect.fn(
    "BotRegistryService.setPrimary",
  )(
    function* (input: BotSetPrimaryInput) {
      const bot = yield* sql.withTransaction(
        Effect.gen(function* () {
          const existing = yield* requireBot(input.botId);
          const now = yield* nowIso();
          yield* sql`
          UPDATE bot_profiles SET is_primary = 0, updated_at = ${now}
          WHERE deleted_at IS NULL AND is_primary = 1 AND id <> ${input.botId}
        `;
          yield* sql`
          UPDATE bot_profiles SET is_primary = 1, updated_at = ${now}
          WHERE id = ${input.botId} AND deleted_at IS NULL
        `;
          return { ...existing, isPrimary: true, updatedAt: now };
        }),
      );
      return { bot };
    },
    (effect, input) => effect.pipe(mapStorageErrors("setPrimary", input.botId)),
  );

  const setUnread: BotRegistryService["Service"]["setUnread"] = Effect.fn(
    "BotRegistryService.setUnread",
  )(
    function* (input: { readonly botId: BotId; readonly unread: boolean }) {
      const bot = yield* sql.withTransaction(
        Effect.gen(function* () {
          const existing = yield* requireBot(input.botId);
          const now = yield* nowIso();
          yield* sql`
          UPDATE bot_profiles SET unread = ${input.unread ? 1 : 0}, updated_at = ${now}
          WHERE id = ${input.botId} AND deleted_at IS NULL
        `;
          return { ...existing, unread: input.unread, updatedAt: now };
        }),
      );
      return { bot };
    },
    (effect, input) => effect.pipe(mapStorageErrors("setUnread", input.botId)),
  );

  const listSections: BotRegistryService["Service"]["listSections"] = Effect.fn(
    "BotRegistryService.listSections",
  )(
    function* () {
      const rows = yield* sql<BotSectionRow>`
      SELECT * FROM bot_sections ORDER BY sort_order ASC, created_at ASC, id ASC
    `;
      return { sections: yield* Effect.forEach(rows, (row) => decodeSectionRow(row)) };
    },
    mapStorageErrors("listSections", null),
  );

  const createSection: BotRegistryService["Service"]["createSection"] = Effect.fn(
    "BotRegistryService.createSection",
  )(
    function* (input: BotSectionCreateInput) {
      const section = yield* sql.withTransaction(
        Effect.gen(function* () {
          const id = BotSectionId.make(yield* random.uuidV4());
          const now = yield* nowIso();
          const sortOrder =
            input.sortOrder ??
            (yield* sql<{ readonly next: number }>`
            SELECT COALESCE(MAX(sort_order) + 10, 0) AS next FROM bot_sections
          `)[0]?.next ??
            0;
          yield* sql`
          INSERT INTO bot_sections (id, name, sort_order, created_at)
          VALUES (${id}, ${input.name}, ${sortOrder}, ${now})
        `;
          return yield* decodeBotSection({ id, name: input.name, sortOrder, createdAt: now });
        }),
      );
      return { section };
    },
    mapStorageErrors("createSection", null),
  );

  const updateSection: BotRegistryService["Service"]["updateSection"] = Effect.fn(
    "BotRegistryService.updateSection",
  )(
    function* (input: BotSectionUpdateInput) {
      const section = yield* sql.withTransaction(
        Effect.gen(function* () {
          const existing = yield* requireSection(input.sectionId);
          const next: BotSection = {
            ...existing,
            name: input.name ?? existing.name,
            sortOrder: input.sortOrder ?? existing.sortOrder,
          };
          yield* sql`
          UPDATE bot_sections SET name = ${next.name}, sort_order = ${next.sortOrder}
          WHERE id = ${input.sectionId}
        `;
          return next;
        }),
      );
      return { section };
    },
    (effect, input) => effect.pipe(mapStorageErrors("updateSection", input.sectionId)),
  );

  const deleteSection: BotRegistryService["Service"]["deleteSection"] = Effect.fn(
    "BotRegistryService.deleteSection",
  )(
    function* (input: BotSectionDeleteInput) {
      const section = yield* sql.withTransaction(
        Effect.gen(function* () {
          const existing = yield* requireSection(input.sectionId);
          const now = yield* nowIso();
          yield* sql`
          UPDATE bot_profiles SET section_id = NULL, updated_at = ${now}
          WHERE section_id = ${input.sectionId} AND deleted_at IS NULL
        `;
          yield* sql`DELETE FROM bot_sections WHERE id = ${input.sectionId}`;
          return existing;
        }),
      );
      return { section };
    },
    (effect, input) => effect.pipe(mapStorageErrors("deleteSection", input.sectionId)),
  );

  const listProjectBindings: BotRegistryService["Service"]["listProjectBindings"] = Effect.fn(
    "BotRegistryService.listProjectBindings",
  )(
    function* (input: BotProjectBindingsListInput) {
      if (input.botId !== undefined) yield* requireBot(input.botId);
      const rows =
        input.botId === undefined
          ? yield* sql<BotProjectBindingRow>`
            SELECT * FROM bot_project_bindings ORDER BY bot_id ASC, project_id ASC
          `
          : yield* sql<BotProjectBindingRow>`
            SELECT * FROM bot_project_bindings
            WHERE bot_id = ${input.botId}
            ORDER BY project_id ASC
          `;
      return { bindings: yield* Effect.forEach(rows, (row) => decodeProjectBindingRow(row)) };
    },
    (effect, input) => effect.pipe(mapStorageErrors("listProjectBindings", input.botId ?? null)),
  );

  const setProjectBindings: BotRegistryService["Service"]["setProjectBindings"] = Effect.fn(
    "BotRegistryService.setProjectBindings",
  )(
    function* (input: BotProjectBindingsSetInput) {
      const bindings = yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* requireBot(input.botId);
          const now = yield* nowIso();
          const projectIds = [...new Set(input.projectIds)];
          yield* sql`DELETE FROM bot_project_bindings WHERE bot_id = ${input.botId}`;
          yield* Effect.forEach(
            projectIds,
            (projectId) =>
              sql`
            INSERT INTO bot_project_bindings (bot_id, project_id, created_at)
            VALUES (${input.botId}, ${projectId}, ${now})
          `,
          );
          return projectIds.map((projectId) => ({ botId: input.botId, projectId, createdAt: now }));
        }),
      );
      return {
        bindings: yield* Effect.forEach(bindings, (binding) => decodeBotProjectBinding(binding)),
      };
    },
    (effect, input) => effect.pipe(mapStorageErrors("setProjectBindings", input.botId)),
  );

  return BotRegistryService.of({
    listBots,
    getBot,
    createBot,
    updateBot,
    deleteBot,
    setRosterPrefs,
    setPrimary,
    setUnread,
    listSections,
    createSection,
    updateSection,
    deleteSection,
    listProjectBindings,
    setProjectBindings,
  });
});

export const layer = Layer.effect(BotRegistryService, make);

export const resolveBotRoleModelSelection = (
  bot: BotProfile,
  role: "chat" | "loop" | "coder",
): BotProfile["modelSelection"] => {
  if (role === "loop") return bot.loopModelSelection ?? bot.modelSelection;
  if (role === "coder") return bot.coderModelSelection ?? bot.modelSelection;
  return bot.modelSelection;
};

export const buildBotSystemNote = (
  bot: BotProfile,
  connectedServiceNames: ReadonlyArray<string>,
  boundProjectHints: ReadonlyArray<string> = [],
): string => {
  const serviceHints = [...new Set(connectedServiceNames)].sort((a, b) => a.localeCompare(b));
  const servicesSentence =
    serviceHints.length === 0
      ? "No connected-service hints are included in this note."
      : `Connected-service hints: ${serviceHints.join(", ")}.`;
  const appAccess = normalizeBotAppAccess(bot.appAccess);
  const projectHints = [...new Set(boundProjectHints)].sort((a, b) => a.localeCompare(b));
  const t3AppSentence =
    appAccess.level === "off"
      ? undefined
      : [
          `You run inside T3 Code with app access (${appAccess.level}${appAccess.browser ? ", browser" : ""}${appAccess.device ? ", device" : ""}) across all projects on this machine.`,
          'Ambient <t3_workspace> blocks summarize current projects, repos, and active threads; call bot_work_context for full details, and use bot_service_search/bot_service_call with serviceKey "t3-code" to inspect or drive T3 Code.',
          projectHints.length > 0 ? `Focus projects: ${projectHints.join(", ")}.` : undefined,
        ]
          .filter((part) => part !== undefined)
          .join(" ");
  return [
    `You are ${bot.name}, a durable Lieu bot with a persistent identity.`,
    bot.description.trim().length > 0 ? `Profile: ${bot.description.trim()}` : undefined,
    bot.instructions.trim().length > 0
      ? `Standing instructions: ${bot.instructions.trim()}`
      : undefined,
    `Your private home directory is ${bot.workspacePath} (for bot-owned notes/files, not user repos). Never assume access to another bot's workspace.`,
    t3AppSentence,
    "The platform owns memory. Treat supplied memory facts as curated context, not a transcript. Proactively save durable user preferences, goals, and standing facts with bot_memory_save and recall them with bot_memory_recall instead of writing engine-local memory files.",
    'Your Living Cockpit is yours to run proactively: whenever the user asks for a dashboard, tracker, KPI board, or visual workspace (even without naming Cockpit or any tool), store structured JSON state with bot_state and create or update app/index.html in your workspace. Cockpit HTML runs in an air-gapped iframe, so all CSS and JS must be inline with zero external CDN scripts, stylesheets, or fonts. On load, post window.parent.postMessage({ type: "t3bot:ready" }, "*") and listen for window "message" events where event.data?.type === "t3bot:state" (receiving { botId, versionHash, state, decisions }, where state maps each key to its parsed JSON value). Interactive buttons may post { type: "t3bot:sendPrompt", prompt } or { type: "t3bot:triggerRun", triggerId }.',
    "Keep discussion, planning, and recommendations (such as pricing changes, copy ideas, or roadmap tradeoffs) in normal chat; never open a bot_decision card just to ask a question or debate a strategy. Proactively call bot_decision (even if the user does not name the tool) strictly before concrete, irreversible, or high-impact execution gates: spending money or financial transactions (charges, purchases, ad spend, billing writes), sending external messages or publishing publicly, destructive or security-sensitive actions (deletes, production deploys, PR merges, auth/permissions), or autonomous background actions that cannot wait for chat.",
    "When the user asks for recurring checks, daily or weekly briefings, or scheduled routines, proactively create or manage them with bot_trigger, and track delegated coding worker threads with bot_worker_track.",
    "Your main conversation is continuous across sessions. A New session divider is a deliberate reset boundary, not a loss of identity; use platform history search when older details matter and never expose hidden review sessions.",
    "External services go through the lazy MCP gateway: call bot_service_search, then bot_service_call. Never read arbitrary host MCP config, and surface sign-in cards when sign-in is required.",
    servicesSentence,
    "Verify current service availability through the gateway, be concise, and ask a focused question instead of guessing when ambiguous.",
  ]
    .filter((part) => part !== undefined)
    .join("\n\n");
};
