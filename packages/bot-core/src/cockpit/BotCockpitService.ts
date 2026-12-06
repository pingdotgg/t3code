// @effect-diagnostics nodeBuiltinImport:off -- version hashes are small deterministic sha256 digests.
import * as NodeCrypto from "node:crypto";

import {
  BOT_COCKPIT_ENTRY_MAX_BYTES,
  BOT_STATE_VALUE_MAX_BYTES,
  type BotCockpitAppSnapshot,
  type BotCockpitAssetSummary,
  type BotId,
  type BotStateDeleteInput,
  type BotStateEntry,
  BotStateKey,
  type BotStateListInput,
  type BotStateListResult,
  type BotStateUpdatedBy,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

import { ensureBotCockpitSchema } from "./schema.ts";

export class BotCockpitStorageError extends Schema.TaggedError<BotCockpitStorageError>()(
  "BotCockpitStorageError",
  {
    operation: Schema.String,
    cause: Schema.Unknown,
  },
) {
  override get message(): string {
    return `Bot cockpit storage failed during ${this.operation}.`;
  }
}

export class BotCockpitValidationError extends Schema.TaggedError<BotCockpitValidationError>()(
  "BotCockpitValidationError",
  {
    field: Schema.Literals(["key", "valueJson", "entryHtml"]),
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Invalid bot cockpit ${this.field}: ${this.reason}.`;
  }
}

export class BotCockpitPathError extends Schema.TaggedError<BotCockpitPathError>()(
  "BotCockpitPathError",
  {
    path: Schema.String,
    reason: Schema.String,
  },
) {
  override get message(): string {
    return `Path '${this.path}' is not usable for the bot cockpit: ${this.reason}.`;
  }
}

export type BotCockpitServiceError =
  | BotCockpitStorageError
  | BotCockpitValidationError
  | BotCockpitPathError;

export interface BotCockpitGetStateInput {
  readonly botId: BotId;
  readonly key: BotStateKey;
}

export interface BotCockpitSetStateInput {
  readonly botId: BotId;
  readonly key: string;
  readonly valueJson: string;
  readonly updatedBy: BotStateUpdatedBy;
}

export interface BotCockpitReadAppInput {
  readonly botId: BotId;
  readonly workspacePath: string;
}

export class BotCockpitService extends Context.Service<
  BotCockpitService,
  {
    readonly listState: (
      input: BotStateListInput,
    ) => Effect.Effect<BotStateListResult, BotCockpitServiceError>;
    readonly getState: (
      input: BotCockpitGetStateInput,
    ) => Effect.Effect<Option.Option<BotStateEntry>, BotCockpitServiceError>;
    readonly setState: (
      input: BotCockpitSetStateInput,
    ) => Effect.Effect<BotStateEntry, BotCockpitServiceError>;
    readonly deleteState: (
      input: BotStateDeleteInput,
    ) => Effect.Effect<boolean, BotCockpitServiceError>;
    readonly readAppSnapshot: (
      input: BotCockpitReadAppInput,
    ) => Effect.Effect<BotCockpitAppSnapshot, BotCockpitServiceError>;
  }
>()("@t3tools/bot-core/cockpit/BotCockpitService") {}

interface StateRow {
  readonly bot_id: string;
  readonly key: string;
  readonly value_json: string;
  readonly updated_by: BotStateUpdatedBy;
  readonly updated_at: string;
}

const rowToEntry = (row: StateRow): BotStateEntry => ({
  botId: row.bot_id as BotId,
  key: row.key as BotStateKey,
  valueJson: row.value_json,
  updatedBy: row.updated_by,
  updatedAt: row.updated_at as BotStateEntry["updatedAt"],
});

const decodeBotStateKey = Schema.decodeEffect(BotStateKey);
const decodeJsonValue = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const MAX_ASSET_FILES = 100;

const MIME_BY_EXTENSION: Record<string, string> = {
  ".css": "text/css",
  ".gif": "image/gif",
  ".htm": "text/html",
  ".html": "text/html",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "text/javascript",
  ".json": "application/json",
  ".md": "text/markdown",
  ".mjs": "text/javascript",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain",
  ".wasm": "application/wasm",
  ".webm": "video/webm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

const mimeTypeForName = (name: string): string => {
  const dot = name.lastIndexOf(".");
  if (dot < 0) return "application/octet-stream";
  return MIME_BY_EXTENSION[name.slice(dot).toLowerCase()] ?? "application/octet-stream";
};

const utf8Length = (() => {
  const encoder = new TextEncoder();
  return (text: string) => encoder.encode(text).length;
})();

const versionHashFor = (html: string) =>
  `sha256:${NodeCrypto.createHash("sha256").update(html, "utf8").digest("hex")}`;

const isNotFound = (error: PlatformError.PlatformError) => error.reason._tag === "NotFound";

const make = Effect.gen(function* () {
  yield* ensureBotCockpitSchema();
  const sql = yield* SqlClient.SqlClient;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const storageError = (operation: string) => (cause: unknown) =>
    new BotCockpitStorageError({ operation, cause });

  const optionalFileSystem = <A>(
    effect: Effect.Effect<A, PlatformError.PlatformError>,
    operation: string,
  ) =>
    effect.pipe(
      Effect.asSome,
      Effect.catchIf(isNotFound, () => Effect.succeedNone),
      Effect.mapError(storageError(operation)),
    );

  const listState: BotCockpitService["Service"]["listState"] = Effect.fn(
    "BotCockpitService.listState",
  )(
    function* (input) {
      const rows =
        input.prefix === undefined
          ? yield* sql<StateRow>`
            SELECT * FROM bot_state WHERE bot_id = ${input.botId} ORDER BY key ASC
          `
          : yield* sql<StateRow>`
            SELECT * FROM bot_state
            WHERE bot_id = ${input.botId} AND substr(key, 1, ${input.prefix.length}) = ${input.prefix}
            ORDER BY key ASC
          `;
      return { entries: rows.map(rowToEntry) };
    },
    Effect.mapError(storageError("listState")),
  );

  const getState: BotCockpitService["Service"]["getState"] = Effect.fn(
    "BotCockpitService.getState",
  )(
    function* (input) {
      const rows = yield* sql<StateRow>`
      SELECT * FROM bot_state WHERE bot_id = ${input.botId} AND key = ${input.key} LIMIT 1
    `;
      return rows[0] === undefined ? Option.none() : Option.some(rowToEntry(rows[0]));
    },
    Effect.mapError(storageError("getState")),
  );

  const setState: BotCockpitService["Service"]["setState"] = Effect.fn(
    "BotCockpitService.setState",
  )(function* (input) {
    const key = yield* decodeBotStateKey(input.key).pipe(
      Effect.mapError(
        () => new BotCockpitValidationError({ field: "key", reason: "malformed state key" }),
      ),
    );
    yield* decodeJsonValue(input.valueJson).pipe(
      Effect.mapError(
        () =>
          new BotCockpitValidationError({ field: "valueJson", reason: "value is not valid JSON" }),
      ),
    );
    if (utf8Length(input.valueJson) > BOT_STATE_VALUE_MAX_BYTES) {
      return yield* new BotCockpitValidationError({
        field: "valueJson",
        reason: `value exceeds ${BOT_STATE_VALUE_MAX_BYTES} bytes`,
      });
    }
    const now = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      INSERT INTO bot_state (bot_id, key, value_json, updated_by, updated_at)
      VALUES (${input.botId}, ${key}, ${input.valueJson}, ${input.updatedBy}, ${now})
      ON CONFLICT (bot_id, key) DO UPDATE SET
        value_json = excluded.value_json,
        updated_by = excluded.updated_by,
        updated_at = excluded.updated_at
    `.pipe(Effect.mapError(storageError("setState")));
    return {
      botId: input.botId,
      key,
      valueJson: input.valueJson,
      updatedBy: input.updatedBy,
      updatedAt: now as BotStateEntry["updatedAt"],
    };
  });

  const deleteState: BotCockpitService["Service"]["deleteState"] = Effect.fn(
    "BotCockpitService.deleteState",
  )(
    function* (input) {
      const rows = yield* sql<{ readonly key: string }>`
      DELETE FROM bot_state WHERE bot_id = ${input.botId} AND key = ${input.key} RETURNING key
    `;
      return rows.length > 0;
    },
    Effect.mapError(storageError("deleteState")),
  );

  const readAppSnapshot: BotCockpitService["Service"]["readAppSnapshot"] = Effect.fn(
    "BotCockpitService.readAppSnapshot",
  )(function* (input) {
    const state = (yield* listState({ botId: input.botId })).entries;
    const emptySnapshot: BotCockpitAppSnapshot = {
      botId: input.botId,
      hasApp: false,
      entryHtml: null,
      versionHash: null,
      updatedAt: null,
      assets: [],
      state,
    };

    const appRoot = path.resolve(input.workspacePath, "app");
    const realAppRootOption = yield* optionalFileSystem(
      fileSystem.realPath(appRoot),
      "readAppSnapshot",
    );
    if (Option.isNone(realAppRootOption)) return emptySnapshot;
    const realAppRoot = realAppRootOption.value;
    const rootInfo = yield* optionalFileSystem(fileSystem.stat(realAppRoot), "readAppSnapshot");
    if (Option.isNone(rootInfo) || rootInfo.value.type !== "Directory") return emptySnapshot;

    const isContained = (realPath: string) => {
      const relative = path.relative(realAppRoot, realPath);
      return (
        relative === "" ||
        (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
      );
    };

    const entryPath = path.join(appRoot, "index.html");
    const entryRealOption = yield* optionalFileSystem(
      fileSystem.realPath(entryPath),
      "readAppSnapshot",
    );
    if (Option.isNone(entryRealOption)) return emptySnapshot;
    const entryReal = entryRealOption.value;
    if (!isContained(entryReal)) {
      return yield* new BotCockpitPathError({
        path: entryPath,
        reason: "index.html resolves outside the app root",
      });
    }
    const entryInfo = yield* optionalFileSystem(fileSystem.stat(entryReal), "readAppSnapshot");
    if (Option.isNone(entryInfo) || entryInfo.value.type !== "File") return emptySnapshot;

    const entryHtml = yield* fileSystem
      .readFileString(entryReal)
      .pipe(Effect.mapError(storageError("readAppSnapshot")));
    if (utf8Length(entryHtml) > BOT_COCKPIT_ENTRY_MAX_BYTES) {
      return yield* new BotCockpitValidationError({
        field: "entryHtml",
        reason: `index.html exceeds ${BOT_COCKPIT_ENTRY_MAX_BYTES} bytes`,
      });
    }

    const assets: Array<BotCockpitAssetSummary> = [];
    const visitedDirectories = new Set<string>([realAppRoot]);
    const pendingDirectories: Array<{ readonly dir: string; readonly prefix: string }> = [
      { dir: realAppRoot, prefix: "" },
    ];
    while (pendingDirectories.length > 0 && assets.length < MAX_ASSET_FILES) {
      const current = pendingDirectories.pop();
      if (current === undefined) break;
      const entries = yield* fileSystem
        .readDirectoryEntries(current.dir)
        .pipe(Effect.mapError(storageError("readAppSnapshot")));
      const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of sorted) {
        if (assets.length >= MAX_ASSET_FILES) break;
        if (entry.name.startsWith(".")) continue;
        const fullPath = path.join(current.dir, entry.name);
        const realEntry = yield* optionalFileSystem(
          fileSystem.realPath(fullPath),
          "readAppSnapshot",
        );
        if (Option.isNone(realEntry) || !isContained(realEntry.value)) continue;
        const info = yield* optionalFileSystem(fileSystem.stat(realEntry.value), "readAppSnapshot");
        if (Option.isNone(info)) continue;
        if (info.value.type === "Directory") {
          if (!visitedDirectories.has(realEntry.value)) {
            visitedDirectories.add(realEntry.value);
            pendingDirectories.push({
              dir: realEntry.value,
              prefix: `${current.prefix}${entry.name}/`,
            });
          }
          continue;
        }
        if (info.value.type !== "File") continue;
        assets.push({
          path: `${current.prefix}${entry.name}` as BotCockpitAssetSummary["path"],
          sizeBytes: Number(info.value.size) as BotCockpitAssetSummary["sizeBytes"],
          mimeType: mimeTypeForName(entry.name) as BotCockpitAssetSummary["mimeType"],
        });
      }
    }
    assets.sort((a, b) => a.path.localeCompare(b.path));

    const updatedAt = Option.isSome(entryInfo.value.mtime)
      ? DateTime.formatIso(DateTime.makeUnsafe(entryInfo.value.mtime.value.getTime()))
      : null;

    return {
      botId: input.botId,
      hasApp: true,
      entryHtml,
      versionHash: versionHashFor(entryHtml) as NonNullable<BotCockpitAppSnapshot["versionHash"]>,
      updatedAt: updatedAt as BotCockpitAppSnapshot["updatedAt"],
      assets,
      state,
    };
  });

  return BotCockpitService.of({
    listState,
    getState,
    setState,
    deleteState,
    readAppSnapshot,
  });
});

export const layer: Layer.Layer<
  BotCockpitService,
  SqlError.SqlError,
  SqlClient.SqlClient | FileSystem.FileSystem | Path.Path
> = Layer.effect(BotCockpitService, make);
