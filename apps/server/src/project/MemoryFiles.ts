import * as NodeSqlite from "node:sqlite";

import type {
  ProjectClaudeMemResult,
  ProjectId,
  ProjectMemoryListResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ProjectService from "./ProjectService.ts";

const MEMORY_NAME = /^[A-Za-z0-9._-]+\.md$/;
const MEMORY_INDEX = "MEMORY.md";
const CLAUDE_MEM_LIMIT = 50;
const MEMORY_READ_LIMIT_BYTES = 1024 * 1024;

export const encodeClaudeProjectDir = (cwd: string): string => cwd.replace(/[^a-zA-Z0-9]/g, "-");

export class MemoryPathError extends Schema.TaggedError<MemoryPathError>()("MemoryPathError", {
  message: Schema.String,
}) {}

export class MemoryFilesError extends Schema.TaggedError<MemoryFilesError>()("MemoryFilesError", {
  message: Schema.String,
}) {}

export type MemoryFileEntry = ProjectMemoryListResult["files"][number];
export type ClaudeMemNote = ProjectClaudeMemResult["observations"][number];

export const resolveClaudeConfigDir = (
  path: Path.Path,
  configured: string | undefined,
  home: string,
): string => {
  const trimmed = configured?.trim() ?? "";
  return trimmed === "" ? path.join(home, ".claude") : path.resolve(trimmed);
};

const toFilesError = (cause: unknown) =>
  new MemoryFilesError({ message: cause instanceof Error ? cause.message : String(cause) });

const resolveMemoryFile = Effect.fn("MemoryFiles.resolveMemoryFile")(function* (
  memoryDir: string,
  name: string,
) {
  const path = yield* Path.Path;
  if (!MEMORY_NAME.test(name) || name.includes("..")) {
    return yield* new MemoryPathError({ message: "Memory file names look like notes.md." });
  }
  const resolved = path.resolve(memoryDir, name);
  if (path.dirname(resolved) !== path.resolve(memoryDir)) {
    return yield* new MemoryPathError({
      message: "Memory files stay in the project memory folder.",
    });
  }
  return resolved;
});

export const listMemoryFiles = Effect.fn("MemoryFiles.list")(function* (memoryDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = yield* fs.readDirectory(memoryDir).pipe(
    Effect.catchIf(
      (error) => error._tag === "PlatformError" && error.reason._tag === "NotFound",
      () => Effect.succeed([] as string[]),
    ),
    Effect.mapError(toFilesError),
  );
  const files: MemoryFileEntry[] = [];
  for (const name of names.filter((entry) => MEMORY_NAME.test(entry)).toSorted()) {
    const info = yield* fs.stat(path.join(memoryDir, name)).pipe(Effect.option);
    if (Option.isNone(info) || info.value.type !== "File") continue;
    files.push({
      name,
      size: Number(info.value.size),
      modifiedAtMs: Option.match(info.value.mtime, {
        onNone: () => 0,
        onSome: (date) => date.getTime(),
      }),
    });
  }
  return files;
});

export const readMemoryFile = Effect.fn("MemoryFiles.read")(function* (
  memoryDir: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* resolveMemoryFile(memoryDir, name);
  const info = yield* fs.stat(file).pipe(Effect.mapError(toFilesError));
  if (Number(info.size) > MEMORY_READ_LIMIT_BYTES) {
    return yield* new MemoryFilesError({
      message: "That memory file is too large to open (over 1 MiB).",
    });
  }
  return yield* fs.readFileString(file).pipe(Effect.mapError(toFilesError));
});

export const writeMemoryFile = Effect.fn("MemoryFiles.write")(function* (
  memoryDir: string,
  name: string,
  content: string,
  options?: { readonly createOnly?: boolean | undefined },
) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* resolveMemoryFile(memoryDir, name);
  yield* fs.makeDirectory(memoryDir, { recursive: true }).pipe(Effect.mapError(toFilesError));
  yield* fs
    .writeFileString(file, content, options?.createOnly === true ? { flag: "wx" } : undefined)
    .pipe(
      Effect.mapError((error) =>
        error.reason._tag === "AlreadyExists"
          ? new MemoryFilesError({ message: `A memory file named ${name} already exists.` })
          : toFilesError(error),
      ),
    );
});

export const removeMemoryFile = Effect.fn("MemoryFiles.remove")(function* (
  memoryDir: string,
  name: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* resolveMemoryFile(memoryDir, name);
  yield* fs.remove(file).pipe(Effect.mapError(toFilesError));
  const index = path.join(memoryDir, MEMORY_INDEX);
  if (name === MEMORY_INDEX) return;
  const text = yield* fs.readFileString(index).pipe(Effect.option);
  if (Option.isNone(text)) return;
  const pointer = new RegExp(`^\\s*[-*]\\s+\\[.*\\]\\(${name.replace(/\./g, "\\.")}\\)`);
  const kept = text.value.split("\n").filter((line) => !pointer.test(line));
  yield* fs.writeFileString(index, kept.join("\n")).pipe(Effect.mapError(toFilesError));
});

interface ClaudeMemRow {
  readonly id: number;
  readonly type: string;
  readonly title: string | null;
  readonly created_at_epoch: number;
}

export const claudeMemObservations = Effect.fn("MemoryFiles.claudeMemObservations")(function* (
  dbPath: string,
  projectName: string,
  limit: number,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(dbPath).pipe(Effect.orElseSucceed(() => false)))) return [];
  return yield* Effect.try({
    try: () => {
      const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
      try {
        const rows = db
          .prepare(
            "SELECT id, type, title, created_at_epoch FROM observations WHERE project = :name OR substr(project, 1, length(:name) + 1) = :name || '/' ORDER BY created_at_epoch DESC LIMIT :limit",
          )
          .all({ name: projectName, limit }) as unknown as ReadonlyArray<ClaudeMemRow>;
        return rows.map((row): ClaudeMemNote => ({
          id: row.id,
          type: row.type,
          title: row.title ?? "",
          createdAtMs: row.created_at_epoch,
        }));
      } finally {
        db.close();
      }
    },
    catch: toFilesError,
  });
});

export class MemoryFiles extends Context.Service<
  MemoryFiles,
  {
    readonly list: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<ProjectMemoryListResult, MemoryFilesError | MemoryPathError>;
    readonly read: (input: {
      readonly projectId: ProjectId;
      readonly name: string;
    }) => Effect.Effect<{ readonly content: string }, MemoryFilesError | MemoryPathError>;
    readonly write: (input: {
      readonly projectId: ProjectId;
      readonly name: string;
      readonly content: string;
      readonly createOnly?: boolean | undefined;
    }) => Effect.Effect<{}, MemoryFilesError | MemoryPathError>;
    readonly remove: (input: {
      readonly projectId: ProjectId;
      readonly name: string;
    }) => Effect.Effect<{}, MemoryFilesError | MemoryPathError>;
    readonly claudeMemObservations: (input: {
      readonly projectId: ProjectId;
    }) => Effect.Effect<ProjectClaudeMemResult, MemoryFilesError>;
  }
>()("t3/project/MemoryFiles") {}

const make = Effect.gen(function* () {
  const projects = yield* ProjectService.ProjectService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const configured = yield* Config.String("CLAUDE_CONFIG_DIR").pipe(Config.option);
  const configDir = resolveClaudeConfigDir(path, Option.getOrUndefined(configured), home);

  const project = Effect.fn("MemoryFiles.project")(function* (projectId: ProjectId) {
    const found = yield* projects.getById(projectId).pipe(Effect.mapError(toFilesError));
    if (Option.isNone(found)) return yield* new MemoryFilesError({ message: "Project not found." });
    return found.value.workspaceRoot;
  });
  const memoryDirOf = (workspaceRoot: string) =>
    path.join(configDir, "projects", encodeClaudeProjectDir(workspaceRoot), "memory");
  const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );

  return MemoryFiles.of({
    list: Effect.fn("MemoryFiles.service.list")(function* ({ projectId }) {
      const root = yield* project(projectId);
      return { files: yield* provide(listMemoryFiles(memoryDirOf(root))) };
    }),
    read: Effect.fn("MemoryFiles.service.read")(function* ({ projectId, name }) {
      const root = yield* project(projectId);
      return { content: yield* provide(readMemoryFile(memoryDirOf(root), name)) };
    }),
    write: Effect.fn("MemoryFiles.service.write")(function* ({
      projectId,
      name,
      content,
      createOnly,
    }) {
      const root = yield* project(projectId);
      yield* provide(writeMemoryFile(memoryDirOf(root), name, content, { createOnly }));
      return {};
    }),
    remove: Effect.fn("MemoryFiles.service.remove")(function* ({ projectId, name }) {
      const root = yield* project(projectId);
      yield* provide(removeMemoryFile(memoryDirOf(root), name));
      return {};
    }),
    claudeMemObservations: Effect.fn("MemoryFiles.service.claudeMemObservations")(function* ({
      projectId,
    }) {
      const root = yield* project(projectId);
      const observations = yield* provide(
        claudeMemObservations(
          path.join(home, ".claude-mem", "claude-mem.db"),
          path.basename(root),
          CLAUDE_MEM_LIMIT,
        ),
      );
      return { observations };
    }),
  });
});

export const layer = Layer.effect(MemoryFiles, make);
